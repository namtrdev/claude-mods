import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren } from 'claude-code'

import type { Filter, Found, Mode, Row } from '../types'

const PANE = 'claude-search'
const TITLE = 'Claude Search'
const FRESH_MS = 5000 // how long what was read from disk is taken as current; after that a search looks again
const MAX_ROWS = 100
const BEFORE = 24 // characters shown ahead of the match, few enough that a narrow column still shows it
const AFTER = 200
const READERS = 6 // processes reading transcripts at once

const query = atom({ plugin: 'session-search', key: 'query' } as const, '')
const mode = atom({ plugin: 'session-search', key: 'mode' } as const, 'both')
const filter = atom({ plugin: 'session-search', key: 'filter' } as const, 'all')
const found = atom({ plugin: 'session-search', key: 'found' } as const, null)
const problem = atom({ plugin: 'session-search', key: 'problem' } as const, '')

const MODES: { value: Mode; label: string }[] = [
  { value: 'messages', label: 'Messages only' },
  { value: 'titles', label: 'Titles only' },
  { value: 'both', label: 'Both' },
]
const FILTERS: { value: Filter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'archived', label: 'Archived' },
]

// Fixed widths, so the header and every row line up; MATCH takes what is left.
const COLS = { status: 12, id: 12, title: 34 }

type Session = { id: string; cli: string; title: string; isArchived: boolean; at: number }
// A transcript's messages, tidied and joined by SEP, so one search runs over all of them. `starts` holds where each
// begins in `text`, `at` the byte its line starts on in the file. `low` is `text` folded, of the same length.
type Transcript = { size: number; at: number[]; starts: number[]; text: string; low: string }
type Part = { path: string; size: number; from: number }

const SEP = '\n' // `tidy` leaves none inside a message

// Lives as long as the module: read from disk when first needed, then only what changed.
const sessions = new Map<string, { stamp: string; session: Session | undefined }>()
const transcripts = new Map<string, Transcript>()
let home = ''
let readAt = -Infinity
let reading: Promise<void> | undefined
let changes = 0 // counts the reads that found something new
let turn = 0 // the newest search; an older one that ends later is dropped

// Of the same length as `text`: İ is the one letter whose lower case is longer.
const fold = (text: string) => text.replaceAll('İ', 'I').toLowerCase()
const tidy = (text: string) => text.normalize('NFC').replace(/\s+/g, ' ').trim()

const parseSession = (json: string): Session | undefined => {
  const one = JSON.parse(json) as Record<string, unknown>
  if (typeof one.sessionId !== 'string' || typeof one.cliSessionId !== 'string') return undefined
  return {
    id: one.sessionId,
    cli: one.cliSessionId,
    title: tidy(typeof one.title === 'string' ? one.title : '') || 'Untitled',
    isArchived: one.isArchived === true,
    at: Number(one.lastActivityAt ?? one.createdAt ?? 0),
  }
}

// Prints, for each `from path` pair, `@<path>` and then `<byte offset>:<JSON strings>` for every message a person or
// Claude wrote in the main conversation. Only their text comes back, an eighth of the lines it stands in. A quote
// inside a message is escaped in JSON, so the keys looked for only ever meet the transcript's own.
const TEXTS = String.raw`
sub string { my $end = $_[0];
  while (($end = index($_, q("), $end)) >= 0) {
    my $i = $end - 1; $i-- while substr($_, $i, 1) eq "\\";
    return substr($_, $_[0], $end - $_[0]) if ($end - $i) % 2; $end++ }
  return }
while (@ARGV) {
  my ($next, $path) = splice @ARGV, 0, 2;
  open my $file, "<:raw", $path or next;
  seek $file, $next, 0; print "\@$path\n";
  while (<$file>) {
    my $at = $next; $next += length;
    my $said = index $_, q("role":"user","content":");
    my $block = index $_, q("type":"text","text":");
    next if $said < 0 && $block < 0;
    next if index($_, q("type":"user")) < 0 && index($_, q("type":"assistant")) < 0;
    next if index($_, q("tool_use_id":)) >= 0 || index($_, q("attachment":{)) >= 0 || index($_, q("type":"api-request)) >= 0
      || index($_, q("isMeta":true)) >= 0 || index($_, q("isSidechain":true)) >= 0 || index($_, q("isCompactSummary":true)) >= 0;
    my @texts;
    if ($said >= 0) { push @texts, string($said + 25) }
    else { while ($block >= 0) {
      my $text = string($block + 22); last unless defined $text;
      push @texts, $text; $block = index $_, q("type":"text","text":"), $block + 22 + length $text } }
    print "$at:", join(",", map { qq("$_") } @texts), "\n" if @texts } }
`

// What was written, without what the app put around it; empty for its own notes.
const parseMessage = (json: string): string => {
  const own = (JSON.parse(`[${json}]`) as string[])
    .join('\n')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
  return /^\s*<(local-command|command-|task-notification)/.test(own) ? '' : tidy(own)
}

const EMPTY: Transcript = { size: 0, at: [], starts: [], text: '', low: '' }

// `known` up to the message at byte `from`, then the messages of `lines`.
const extend = (known: Transcript, from: number, size: number, lines: string[]): Transcript => {
  const kept = known.at.findIndex(at => at >= from)
  const count = kept < 0 ? known.at.length : kept
  const at = known.at.slice(0, count)
  const starts = known.starts.slice(0, count)
  const head = kept < 0 ? known.text : known.text.slice(0, known.starts[count])
  const texts: string[] = []
  let length = head.length
  for (const line of lines) {
    const colon = line.indexOf(':')
    try {
      const text = parseMessage(line.slice(colon + 1))
      if (text === '') continue
      at.push(Number(line.slice(0, colon)))
      starts.push(length)
      texts.push(text, SEP)
      length += text.length + 1
    } catch {
      // Cut short; read again with what follows it.
    }
  }
  const text = head + texts.join('')
  return { size, at, starts, text, low: fold(text) }
}

const readParts = async ($: EngineInterface, parts: Part[]) => {
  let left = parts
  while (left.length > 0) {
    const out = await $.process.run(['perl', '-e', TEXTS, ...left.flatMap(one => [String(one.from), one.path])])
    if (out.exitCode !== 0) throw new Error(`could not read the transcripts: ${out.stderr.trim()}`)
    const lines = new Map<string, string[]>()
    let current: string[] = []
    for (const line of out.stdout.split('\n')) {
      if (line.startsWith('@')) lines.set(line.slice(1), (current = []))
      else if (line !== '') current.push(line)
    }
    for (const one of left) {
      const its = lines.get(one.path)
      if (its !== undefined) {
        transcripts.set(one.path, extend(transcripts.get(one.path) ?? EMPTY, one.from, one.size, its))
      }
    }
    if (!out.isStdoutTruncated) return
    // The output has a limit: go on from the last message that came whole.
    const last = left.findIndex(one => one.path === [...lines.keys()].at(-1))
    const from = transcripts.get(left[last]?.path ?? '')?.at.at(-1) ?? 0
    const isStuck = last <= 0 && from <= (left[0]?.from ?? 0)
    left = left.slice(Math.max(last, 0)).map((one, i) => (i === 0 ? { ...one, from } : one))
    if (isStuck) left = left.slice(1)
  }
}

const STAT = `for f in "$1"/*/*/local_*.json "$2"/*/*.jsonl; do [ -f "$f" ] && printf '%s\\0' "$f"; done | xargs -0 stat -f '%m %z %N'`

const readDisk = async ($: EngineInterface) => {
  if (home === '') home = (await $.process.run(['printenv', 'HOME'])).stdout.trim()
  const app = `${home}/Library/Application Support/Claude/claude-code-sessions`
  const out = await $.process.run(['sh', '-c', STAT, 'sh', app, `${home}/.claude/projects`])
  const files = out.stdout.split('\n').flatMap(line => {
    const [, time, size, path] = /^(\d+) (\d+) (.+)$/.exec(line) ?? []
    return path === undefined ? [] : [{ stamp: `${time} ${size}`, size: Number(size), path }]
  })

  const records = files.filter(one => one.path.endsWith('.json'))
  await Promise.all(
    records.map(async ({ path, stamp }) => {
      if (sessions.get(path)?.stamp === stamp) return
      try {
        sessions.set(path, { stamp, session: parseSession(await $.fs.read(path)) })
        changes++
      } catch {
        // Being written; the next search reads it.
      }
    }),
  )
  const there = new Set(records.map(one => one.path))
  for (const path of sessions.keys()) if (!there.has(path) && sessions.delete(path)) changes++

  const cliIds = new Set(listed().map(one => one.cli))
  const grown = files.flatMap((one): Part[] => {
    if (!one.path.endsWith('.jsonl') || !cliIds.has(cliOf(one.path))) return []
    const known = transcripts.get(one.path)
    if (known?.size === one.size) return []
    // Read again from the last message kept; from the start if the file was written anew.
    return [
      {
        path: one.path,
        size: one.size,
        from: known !== undefined && known.size < one.size ? (known.at.at(-1) ?? 0) : 0,
      },
    ]
  })
  if (grown.length > 0) {
    // Shared out by how much there is to read, the largest first, each to the reader with the least so far.
    const readers = Array.from({ length: Math.min(READERS, grown.length) }, () => ({ bytes: 0, parts: [] as Part[] }))
    for (const one of grown.sort((a, b) => b.size - b.from - (a.size - a.from))) {
      const least = readers.reduce((a, b) => (b.bytes < a.bytes ? b : a))
      least.bytes += one.size - one.from
      least.parts.push(one)
    }
    await Promise.all(readers.map(one => readParts($, one.parts)))
    changes++
  }
  readAt = await $.clock.now()
}

const cliOf = (path: string) => path.slice(path.lastIndexOf('/') + 1, -'.jsonl'.length)
const folderOf = (path: string) => path.slice(0, path.lastIndexOf('/'))
let own = '' // this session's id

// The app keeps a folder per account and organization, and opens only the sessions of the one signed in: that of this
// session. In a terminal session none is known, so all are listed.
const listed = (): Session[] => {
  const all = [...sessions].flatMap(([path, { session }]) =>
    session === undefined ? [] : [{ folder: folderOf(path), session }],
  )
  const mine = all.find(one => one.session.cli === own)?.folder
  return all.filter(one => mine === undefined || one.folder === mine).map(one => one.session)
}

const around = (text: string, at: number, length: number) => {
  const start = at <= BEFORE ? 0 : at - BEFORE
  const end = Math.min(text.length, at + length + AFTER)
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
}

// The newest message that holds `needle`, cut around it; undefined for none.
const newest = (one: Transcript, needle: string) => {
  const hit = one.low.lastIndexOf(needle)
  if (hit < 0) return undefined
  let [low, high] = [0, one.starts.length - 1]
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (one.starts[middle]! <= hit) low = middle
    else high = middle - 1
  }
  const [start, end] = [one.starts[low]!, (one.starts[low + 1] ?? one.text.length) - SEP.length]
  return around(one.text.slice(start, end), one.low.indexOf(needle, start) - start, needle.length)
}

const find = (words: string, where: Mode, which: Filter): Found => {
  const needle = fold(words)
  const byCli = new Map([...transcripts].map(([path, one]) => [cliOf(path), one]))
  const rows = listed()
    .filter(one => which === 'all' || one.isArchived === (which === 'archived'))
    .sort((a, b) => b.at - a.at)
    .flatMap((one): Row[] => {
      const transcript = where === 'titles' ? undefined : byCli.get(one.cli)
      const snippet = transcript === undefined ? undefined : newest(transcript, needle)
      if (snippet === undefined && (where === 'messages' || !fold(one.title).includes(needle))) return []
      return [{ id: one.id, cli: one.cli, title: one.title, isArchived: one.isArchived, snippet: snippet ?? '' }]
    })
  return { query: words, rows: rows.slice(0, MAX_ROWS), total: rows.length }
}

// Reads what changed on disk, unless that was just done; searches that come meanwhile share the one read.
const refresh = async ($: EngineInterface) => {
  if ((await $.clock.now()) - readAt <= FRESH_MS) return
  reading ??= readDisk($).finally(() => {
    reading = undefined
  })
  await reading
}

// Answers from memory at once, then looks at the disk and answers again if something changed there.
const search = async ($: EngineInterface, typed: string) => {
  const mine = ++turn
  const words = tidy(typed)
  const show = async () => {
    const [where, which] = [await read($, mode), await read($, filter)]
    if (mine === turn) await update($, found, () => (words === '' ? null : find(words, where, which)))
  }
  try {
    if (readAt > 0 || words === '') await show()
    const seen = readAt > 0 ? changes : -1
    await refresh($)
    if (words !== '' && changes !== seen) await show()
    if (mine === turn && (await read($, problem)) !== '') await update($, problem, () => '')
  } catch (error) {
    await update($, problem, () => `The search failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const openSession = async ($: EngineInterface, row: Row) => {
  const ran = await $.process.run(['open', `claude://claude.ai/epitaxy/${row.id}`])
  await update($, problem, () => (ran.exitCode === 0 ? '' : `Could not open “${row.title}”: ${ran.stderr.trim()}`))
}

// The text in parts, each marked as the words searched for or not.
const split = (text: string, words: string) => {
  const [low, needle] = [fold(text), fold(words)]
  const parts: { text: string; isHit: boolean }[] = []
  let from = 0
  for (let at = low.indexOf(needle); needle !== '' && at >= 0; at = low.indexOf(needle, from)) {
    if (at > from) parts.push({ text: text.slice(from, at), isHit: false })
    parts.push({ text: text.slice(at, at + needle.length), isHit: true })
    from = at + needle.length
  }
  if (from < text.length) parts.push({ text: text.slice(from), isHit: false })
  return parts
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    own = await $.session.id()
    await $.command.register({
      name: 'claude-search',
      description: 'Search your sessions by message or title',
      argumentHint: '[words]',
    })

    return next(e)
  })

  on('command.run', { command: 'claude-search' }, async ($, e) => {
    const words = e.args.trim()
    if (words !== '') await update($, query, () => words)
    await $.ui.open({ id: PANE, title: TITLE, placement: 'full', focus: true, closeOnEscape: true })
    void search($, await read($, query))

    return { text: 'Claude Search opened.' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Input, Text } = $.ui.resolve(e)
    const [where, which, result, trouble] = [
      await read($, mode),
      await read($, filter),
      await read($, found),
      await read($, problem),
    ]
    let typed = result?.query ?? (await read($, query))

    const marked = (text: string, words: string) =>
      split(text, words).map(part =>
        part.isHit ? (
          <Text bold color="#1f1f1f" backgroundColor="#ffe066">
            {part.text}
          </Text>
        ) : (
          part.text
        ),
      )
    const line = (status: RenderChildren, id: RenderChildren, title: RenderChildren, match: RenderChildren) => [
      <Box width={COLS.status} flexShrink={0} overflow="hidden">
        {status}
      </Box>,
      <Box width={COLS.id} flexShrink={0} overflow="hidden">
        {id}
      </Box>,
      <Box width={COLS.title} flexShrink={0} overflow="hidden" paddingRight={2}>
        {title}
      </Box>,
      <Box flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
        {match}
      </Box>,
    ]
    const head = (text: string) => (
      <Text dimColor bold>
        {text}
      </Text>
    )

    return (
      <Box flexDirection="column" gap={1} padding={1}>
        {Input !== undefined && (
          <Input
            key="query"
            placeholder="Search your sessions"
            value={await read($, query)}
            submitLabel="search"
            autoFocus
            onInput={value => {
              typed = value
              void search($, value)
            }}
            onSubmit={async value => {
              typed = value
              await update($, query, () => value)
              await search($, value)
            }}
          />
        )}
        <Box columnGap={4} rowGap={1} flexWrap="wrap">
          <Box gap={1} alignItems="center">
            <Text dimColor>Search in</Text>
            {MODES.map(one => (
              <Button
                key={`mode:${one.value}`}
                label={one.label}
                variant={one.value === where ? 'primary' : 'secondary'}
                onPress={async () => {
                  await update($, mode, () => one.value)
                  await search($, typed)
                }}
              />
            ))}
          </Box>
          <Box gap={1} alignItems="center">
            <Text dimColor>Show</Text>
            {FILTERS.map(one => (
              <Button
                key={`filter:${one.value}`}
                label={one.label}
                variant={one.value === which ? 'primary' : 'secondary'}
                onPress={async () => {
                  await update($, filter, () => one.value)
                  await search($, typed)
                }}
              />
            ))}
          </Box>
        </Box>
        {trouble !== '' && <Text color="red">{trouble}</Text>}
        {result !== null && (
          <Text dimColor>
            {result.total === 0
              ? `No session matches “${result.query}”.`
              : `${result.total} ${result.total === 1 ? 'session matches' : 'sessions match'} “${result.query}”${
                  result.total > result.rows.length ? `, the newest ${result.rows.length} shown` : ''
                }`}
          </Text>
        )}
        {/* The terminal keeps a column at a row's left for its focus bar; the header leaves the same. */}
        {result !== null && result.rows.length > 0 && (
          <Box flexDirection="column">
            <Box paddingLeft={e.surface === 'terminal' ? 2 : 1} paddingRight={1}>
              {line(head('STATUS'), head('SESSION ID'), head('TITLE'), head('MATCH'))}
            </Box>
            {result.rows.map(row => (
              <Button key={`open:${row.id}`} label={`Open ${row.title}`} plain onPress={() => openSession($, row)}>
                <Box key={`row:${row.id}`} paddingX={1} paddingY={0.5} hover={{ backgroundColor: 'promptBorder' }}>
                  {line(
                    <Text color={row.isArchived ? '#9ca3af' : '#3fb950'}>
                      {row.isArchived ? 'Archived' : 'Active'}
                    </Text>,
                    <Text mono>{row.cli.slice(0, 8)}</Text>,
                    <Text wrap="truncate">{where === 'messages' ? row.title : marked(row.title, result.query)}</Text>,
                    row.snippet === '' ? (
                      <Text dimColor>–</Text>
                    ) : (
                      <Text wrap="truncate">{marked(row.snippet, result.query)}</Text>
                    ),
                  )}
                </Box>
              </Button>
            ))}
          </Box>
        )}
      </Box>
    )
  })
}
