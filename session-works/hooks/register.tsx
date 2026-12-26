import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren } from 'claude-code'

import type { Filter, Row } from '../types'

const PANE = 'claude-works'
const TITLE = 'Claude Works'
const MAX_ROWS = 200
const SETTLE_MS = [0, 300, 1000] // when to look for the app's record of what it just did
const DONE = 'done:' // `done:<session id>` in the store; a key per session, so two sessions never overwrite each other

const filter = atom({ plugin: 'session-works', key: 'filter' } as const, 'active')
const rows = atom({ plugin: 'session-works', key: 'rows' } as const, null)
const busy = atom({ plugin: 'session-works', key: 'busy' } as const, [])
const problem = atom({ plugin: 'session-works', key: 'problem' } as const, '')

const FILTERS: { value: Filter; label: string }[] = [
  { value: 'active', label: 'Active' },
  { value: 'archived', label: 'Archived' },
  { value: 'all', label: 'All' },
]

// Fixed widths, so the header and every row line up; TITLE takes what is left.
const COLS = { status: 12, id: 12 }
// The desktop draws the actions as links, for the hand cursor and, while one runs, the progress cursor: its buttons keep
// the arrow. A link has to lead somewhere, so an open in the browser (cmd-click) lands on Claude Code's page. Elsewhere
// they are buttons, which the keyboard reaches. An action's two labels are of one length, so they line up in every row.
const ACTION_HREF = 'https://claude.ai/code'
const ACTIONS = { link: { archive: 8, done: 6 }, button: { archive: 12, done: 9 } }

type Session = { id: string; cli: string; title: string; isArchived: boolean; at: number }

// The app's records, read again only when their file changed.
const records = new Map<string, { stamp: string; session: Session | undefined }>()
let own = '' // this session's id
let latest = 0 // the newest load; an older one that ends later is dropped

const parseSession = (json: string): Session | undefined => {
  const one = JSON.parse(json) as Record<string, unknown>
  if (typeof one.sessionId !== 'string' || typeof one.cliSessionId !== 'string') return undefined
  const title = typeof one.title === 'string' ? one.title.replace(/\s+/g, ' ').trim() : ''
  return {
    id: one.sessionId,
    cli: one.cliSessionId,
    title: title || 'Untitled',
    isArchived: one.isArchived === true,
    at: Number(one.lastActivityAt ?? one.createdAt ?? 0),
  }
}

const STAT = `for f in "$HOME/Library/Application Support/Claude/claude-code-sessions"/*/*/local_*.json; do [ -f "$f" ] && printf '%s\\0' "$f"; done | xargs -0 stat -f '%m %z %N'`

const readRecords = async ($: EngineInterface) => {
  const out = await $.process.run(['sh', '-c', STAT])
  const files = new Map(
    out.stdout.split('\n').flatMap(line => {
      const [, stamp, path] = /^(\d+ \d+) (.+)$/.exec(line) ?? []
      return stamp === undefined || path === undefined ? [] : [[path, stamp] as const]
    }),
  )
  await Promise.all(
    [...files].map(async ([path, stamp]) => {
      if (records.get(path)?.stamp === stamp) return
      try {
        records.set(path, { stamp, session: parseSession(await $.fs.read(path)) })
      } catch {
        // Being written; the next load reads it.
      }
    }),
  )
  for (const path of records.keys()) if (!files.has(path)) records.delete(path)
}

const folderOf = (path: string) => path.slice(0, path.lastIndexOf('/'))

// The app keeps a folder per account and organization, and opens only the sessions of the one signed in: that of this
// session. In a terminal session none is known, so all are listed.
const listed = (): Session[] => {
  const all = [...records].flatMap(([path, { session }]) =>
    session === undefined ? [] : [{ folder: folderOf(path), session }],
  )
  const mine = all.find(one => one.session.cli === own)?.folder
  return all.filter(one => mine === undefined || one.folder === mine).map(one => one.session)
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const load = async ($: EngineInterface) => {
  const mine = ++latest
  try {
    const [keys] = await Promise.all([$.store.keys(), readRecords($)])
    if (mine !== latest) return
    const done = new Set(keys.filter(key => key.startsWith(DONE)).map(key => key.slice(DONE.length)))
    const list = listed()
      .sort((a, b) => b.at - a.at)
      .map(({ id, cli, title, isArchived }): Row => ({ id, cli, title, isArchived, isDone: done.has(id) }))
    await update($, rows, () => list)
  } catch (error) {
    await update($, problem, () => `Could not read the sessions: ${messageOf(error)}`)
  }
}

const openSession = async ($: EngineInterface, row: Row) => {
  const ran = await $.process.run(['open', `claude://claude.ai/epitaxy/${row.id}`])
  await update($, problem, () => (ran.exitCode === 0 ? '' : `Could not open “${row.title}”: ${ran.stderr.trim()}`))
}

const toggleDone = async ($: EngineInterface, row: Row) => {
  if (row.isDone) await $.store.delete(`${DONE}${row.id}`)
  else await $.store.set(`${DONE}${row.id}`, true)
  await load($)
}

// The app archives, by its own tool: it stops the session and cleans up its worktree, or says why it will not. Its
// record tells which happened.
const toggleArchived = async ($: EngineInterface, row: Row) => {
  if ((await read($, busy)).includes(row.id)) return
  await update($, busy, list => [...list, row.id])
  const verb = row.isArchived ? 'restore' : 'archive'
  try {
    await update($, problem, () => '')
    const result = await $.mcp.call('ccd_session_mgmt', row.isArchived ? 'unarchive_session' : 'archive_session', {
      session_id: row.id,
    })
    for (const wait of SETTLE_MS) {
      if (wait > 0) await $.clock.sleep(wait)
      await load($)
      const now = (await read($, rows))?.find(one => one.id === row.id)
      if (now === undefined || now.isArchived !== row.isArchived) return
    }
    const said = result.content.map(block => (block.type === 'text' ? block.text : '')).join(' ')
    await update($, problem, () => `Could not ${verb} “${row.title}”: ${said.trim() || 'the app gave no reason'}`)
  } catch (error) {
    await update($, problem, () => `Could not ${verb} “${row.title}”: ${messageOf(error)}`)
  } finally {
    await update($, busy, list => list.filter(id => id !== row.id))
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    own = await $.session.id()
    await update($, busy, () => []) // a reload drops the call that would have cleared it
    await $.command.register({
      name: 'claude-works',
      description: 'List your sessions; archive them or mark them done',
    })

    return next(e)
  })

  on('command.run', { command: 'claude-works' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE, placement: 'full', focus: true, closeOnEscape: true })
    void load($)

    return { text: 'Claude Works opened.' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Markdown, Text } = $.ui.resolve(e)
    const [which, list, trouble] = [await read($, filter), await read($, rows), await read($, problem)]
    const waiting = await read($, busy)
    const isLink = e.surface === 'desktop'
    const widths = isLink ? ACTIONS.link : ACTIONS.button
    const all = (list ?? []).filter(one => which === 'all' || one.isArchived === (which === 'archived'))
    const shown = all.slice(0, MAX_ROWS)

    const cell = (width: number, child: RenderChildren) => (
      <Box width={width} flexShrink={0} overflow="hidden">
        {child}
      </Box>
    )
    const line = (status: RenderChildren, id: RenderChildren, title: RenderChildren) => [
      cell(COLS.status, status),
      cell(COLS.id, id),
      <Box flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden" paddingRight={2}>
        {title}
      </Box>,
    ]
    // The surface shows a press as running until its promise ends, so `run` is returned.
    const action = (key: string, label: string, isDim: boolean, run: () => Promise<void>) =>
      isLink ? (
        <Markdown key={key} text={`[${label}](${ACTION_HREF})`} dimColor={isDim} onLinkPress={run} />
      ) : (
        <Button key={key} label={label} dimColor={isDim} onPress={run} />
      )
    const head = (text: string) => (
      <Text dimColor bold>
        {text}
      </Text>
    )

    return (
      <Box flexDirection="column" gap={1} padding={1}>
        <Box gap={1} alignItems="center">
          <Text dimColor>Show</Text>
          {FILTERS.map(one => (
            <Button
              key={`filter:${one.value}`}
              label={one.label}
              variant={one.value === which ? 'primary' : 'secondary'}
              onPress={async () => {
                await update($, filter, () => one.value)
                await load($)
              }}
            />
          ))}
        </Box>
        {trouble !== '' && <Text color="red">{trouble}</Text>}
        {list !== null && (
          <Text dimColor>
            {all.length === 0
              ? 'No sessions here.'
              : `${all.length} ${all.length === 1 ? 'session' : 'sessions'}${
                  all.length > shown.length ? `, the newest ${shown.length} shown` : ''
                }`}
          </Text>
        )}
        {shown.length > 0 && (
          <Box flexDirection="column">
            <Box>
              {/* The terminal keeps a column at a row's left for its focus bar; the header leaves the same. */}
              <Box flexGrow={1} flexShrink={1} minWidth={0} paddingLeft={e.surface === 'terminal' ? 2 : 1}>
                {line(head('STATUS'), head('SESSION ID'), head('TITLE'))}
              </Box>
              {cell(widths.archive + widths.done, head('ACTIONS'))}
            </Box>
            {shown.map(row => {
              const isOver = row.isArchived || row.isDone
              // `subtle` is the theme's faintest text, about a fifth as strong as its plain one, light or dark.
              const look = isOver ? { color: 'subtle', strikethrough: true } : {}
              return (
                <Box key={`row:${row.id}`} alignItems="center" hover={{ backgroundColor: 'promptBorder' }}>
                  <Box flexGrow={1} flexShrink={1} minWidth={0} flexDirection="column">
                    <Button
                      key={`open:${row.id}`}
                      label={`Open ${row.title}`}
                      plain
                      onPress={() => openSession($, row)}
                    >
                      <Box key={`line:${row.id}`} paddingLeft={1} paddingY={0.5}>
                        {line(
                          <Text color="#3fb950" {...look}>
                            {row.isArchived ? 'Archived' : row.isDone ? 'Done' : 'Active'}
                          </Text>,
                          <Text mono {...look}>
                            {row.cli.slice(0, 8)}
                          </Text>,
                          <Text wrap="truncate" {...look} hover={{ ...look, underline: true }}>
                            {row.title}
                          </Text>,
                        )}
                      </Box>
                    </Button>
                  </Box>
                  {cell(
                    widths.archive,
                    action(
                      `archive:${row.id}`,
                      waiting.includes(row.id) ? '...' : row.isArchived ? 'Restore' : 'Archive',
                      isOver,
                      () => toggleArchived($, row),
                    ),
                  )}
                  {cell(
                    widths.done,
                    action(`done:${row.id}`, row.isDone ? 'Undo' : 'Done', isOver, () => toggleDone($, row)),
                  )}
                </Box>
              )
            })}
          </Box>
        )}
      </Box>
    )
  })
}
