import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import { icon } from './icons'

import type { Loaded } from '../types'

const files = atom({ plugin: 'context-files', key: 'files' } as const, [])
const nested = atom({ plugin: 'context-files', key: 'nested' } as const, [])
const isExpanded = atom({ plugin: 'context-files', key: 'isExpanded' } as const, true)

const ORDER = ['managed', 'user', 'project', 'local', 'memory']
const COLOR: Record<string, string> = {
  managed: '#ff7a7a',
  user: '#5fe3ff',
  project: '#7dff9a',
  local: '#ffe066',
  memory: '#ff8ae8',
  nested: '#c4a7ff',
}

// An instructions or nested_memory attachment reads "Contents of <path> (<what it is>):\n\n<text>",
// one block per file; the parenthesis is left out for some files.
const HEAD = /^Contents of (.+?)(?: \(([^\n]*?)\))?:\n/gm

const kindOf = (note: string | undefined) => {
  const n = (note ?? '').toLowerCase()
  if (n.includes('global') || n.startsWith('user')) return 'user'
  if (n.includes('managed') || n.includes('organization')) return 'managed'
  if (n.includes('memory')) return 'memory'
  if (n.includes('private') || n.includes('local')) return 'local'
  if (n.includes('project') || n.includes('checked into')) return 'project'
  return 'project'
}

const parseBlocks = (text: string, fixed?: string): Loaded[] => {
  const heads = [...text.matchAll(HEAD)]

  return heads.map((head, i) => {
    const start = (head.index ?? 0) + head[0].length
    const end = i + 1 < heads.length ? (heads[i + 1].index ?? text.length) : text.length

    return { path: head[1], kind: fixed ?? kindOf(head[2]), chars: Math.max(0, end - start) }
  })
}

const tokens = (chars: number) => {
  const n = Math.round(chars / 4)
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

type Part = { path: string; content: string }
type Found = { dir: string; name: string; parts: readonly Part[] }
type Host = {
  fs: {
    read: (path: string) => Promise<string>
    ancestors: (r: { names: readonly string[]; of?: string; below?: string }) => Promise<readonly Found[]>
  }
  session: { root: () => Promise<string>; cwd: () => Promise<string> }
}

const USER_FILE = /^(?:\/Users|\/home)\/[^/]+\/\.claude\/CLAUDE\.md$/
const MEMORY_FILE = /(?:^|\/)(?:CLAUDE|AGENTS)(?:\.local)?\.md$/
const NAMES = ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md']

// The engine's `prompt.context` and `prompt.attachment` events do not always reach a plugin (a higher-tier
// plugin can bypass it), so the band can also look for the files itself, as the engine's own loader does.
const toLoaded = (found: readonly Found[], fixed?: string): Loaded[] =>
  found.flatMap(one =>
    one.parts.map((part, i) => ({
      path: part.path,
      kind: fixed ?? (USER_FILE.test(part.path) ? 'user' : part.path.endsWith('CLAUDE.local.md') ? 'local' : 'project'),
      chars: part.content.length,
      parent: i === 0 ? undefined : one.parts[0].path,
    })),
  )

const discover = async ($: Host): Promise<Loaded[]> => {
  try {
    const found = toLoaded(await $.fs.ancestors({ names: NAMES }))
    // The user's own file is not in a folder above the project, so read it from the home folder.
    const home = /^(?:\/Users|\/home)\/[^/]+/.exec(await $.session.cwd())?.[0]
    if (home !== undefined && !found.some(one => USER_FILE.test(one.path))) {
      const path = `${home}/.claude/CLAUDE.md`
      const text = await $.fs.read(path).catch(() => '')
      if (text !== '') {
        found.unshift({ path, kind: 'user', chars: text.length })
      }
    }
    return found
  } catch {
    return []
  }
}

type ToolUse = { tool: string; input: Record<string, unknown>; text?: string; isError?: boolean; agentId?: string }
type Message = { toolUses: readonly ToolUse[]; uuid?: string }
type Range = { last?: number; after?: string; agentId?: string }
type StateHost = Parameters<typeof update>[0]
type Scan = Host & {
  session: Host['session'] & {
    messages: (args?: Range) => Promise<readonly Message[] | { deny: string }>
  }
}

// Undefined when the conversation cannot be read, or the row to read on from is gone.
const messagesOf = async ($: Scan, range: Range): Promise<readonly Message[] | undefined> => {
  try {
    const rows = await $.session.messages(range)
    return 'deny' in rows ? undefined : rows
  } catch {
    return undefined
  }
}

// What the scans so far have covered, so that each one reads only what the conversation gained since. A hot reload
// starts these over, and so does everything that empties the `nested` list.
const readTo = new Map<string, string>() // conversation ('' is the main one) -> the row it was read to
const agents = new Set<string>()
const dirsToWalk = new Set<string>()
const walked = new Set<string>()
const known = new Map<string, Loaded>()
let hasNews = false

const forget = () => {
  for (const one of [readTo, agents, dirsToWalk, walked, known]) one.clear()
  hasNews = false
}

const isAnswered = (use: ToolUse) => use.text !== undefined || use.isError === true

const newRows = async ($: Scan, agentId?: string): Promise<readonly Message[]> => {
  const id = agentId ?? ''
  const who = agentId === undefined ? {} : { agentId }
  const after = readTo.get(id)
  const rows =
    (after === undefined ? undefined : await messagesOf($, { ...who, after })) ??
    (await messagesOf($, { ...who, last: 600 })) ??
    []
  // A call still running is answered in its own row later, so the next read starts before the first such row.
  const open = rows.findIndex(row => (row.toolUses ?? []).some(use => !isAnswered(use)))
  const upTo = open < 0 ? rows[rows.length - 1] : rows[open - 1]
  if (upTo?.uuid !== undefined) readTo.set(id, upTo.uuid)

  return rows
}

const learn = (one: Loaded) => {
  const had = known.get(one.path)
  if (had !== undefined && had.chars === one.chars) return
  known.set(one.path, one)
  hasNews = true
}

const take = (rows: readonly Message[]) => {
  for (const row of rows) {
    for (const use of row.toolUses ?? []) {
      if (use.agentId !== undefined) agents.add(use.agentId)
      const file = use.input?.file_path
      if (typeof file !== 'string' || use.isError === true) continue
      const dir = file.slice(0, file.lastIndexOf('/'))
      if (MEMORY_FILE.test(file)) {
        if (use.tool === 'Read' && isAnswered(use)) {
          learn({ path: file, kind: 'project', chars: use.text?.length ?? 0 })
        }
        // A new instructions file counts for every folder below it: walk those again.
        if (use.tool === 'Write') {
          for (const one of walked) if (`${one}/`.startsWith(`${dir}/`)) walked.delete(one)
        }
      }
      if (['Read', 'Edit', 'Write'].includes(use.tool) && !walked.has(dir)) dirsToWalk.add(dir)
    }
  }
}

const scanTranscript = async ($: Scan) => {
  take(await newRows($))
  for (const id of agents) take(await newRows($, id))
  const dirs = [...dirsToWalk].slice(0, 40)
  if (dirs.length === 0) return
  const below = await $.session.root()
  for (const dir of dirs) {
    try {
      for (const one of toLoaded(await $.fs.ancestors({ names: NAMES, of: `${dir}/_`, below }), 'project')) learn(one)
    } catch {
      // A folder outside the project or one the session may not read has no nested files to show.
    }
    dirsToWalk.delete(dir)
    walked.add(dir)
  }
}

const same = (a: Loaded[], b: Loaded[]) => a.length === b.length && a.every((one, i) => one.path === b[i].path)
const merge = (prev: Loaded[], more: Loaded[]) => [...prev.filter(one => !more.some(m => m.path === one.path)), ...more]

const scanOnce = async ($: Scan & StateHost) => {
  await scanTranscript($)
  if (!hasNews) return
  const found = [...known.values()]
  await update($, nested, prev => (same(prev, merge(prev, found)) ? prev : merge(prev, found)))
  hasNews = false
}

// One at a time: two at once would both read on from the same row.
let scanning: Promise<void> = Promise.resolve()
const scan = ($: Scan & StateHost) => {
  scanning = scanning.catch(() => undefined).then(() => scanOnce($))
  return scanning
}

// The same look-up as at the start of a session and after each turn, run on demand and from the beginning.
const refresh = async ($: Scan & StateHost) => {
  const found = await discover($)
  if (found.length > 0) {
    await update($, files, prev => merge(prev, found))
  }
  forget()
  await scan($)
}

type Node = { name: string; kids: Map<string, Node>; files: Loaded[] }

const tidy = (path: string) => path.replace(/^\/(?:Users|home)\/[^/]+/, '~')

// The files as a folder tree under the folder they all share.
const tree = (items: Loaded[]): { root: string; top: Node } => {
  const dirs = items.map(one => one.path.split('/').slice(0, -1))
  let common = dirs[0] ?? []
  for (const dir of dirs) {
    let i = 0
    while (i < common.length && i < dir.length && common[i] === dir[i]) i += 1
    common = common.slice(0, i)
  }
  const top: Node = { name: '', kids: new Map(), files: [] }
  for (const [at, one] of items.entries()) {
    let node = top
    for (const part of dirs[at].slice(common.length)) {
      const next: Node = node.kids.get(part) ?? { name: part, kids: new Map(), files: [] }
      node.kids.set(part, next)
      node = next
    }
    node.files.push(one)
  }

  return { root: tidy(common.join('/')) || '/', top }
}

// Files before folders, each sorted by name.
const sorted = (node: Node) => ({
  files: [...node.files].sort((a, b) => a.path.localeCompare(b.path)),
  kids: [...node.kids.values()].sort((a, b) => a.name.localeCompare(b.name)),
})

type TreeRow = { guides: boolean[]; isLast: boolean; name: string; file?: Loaded }

// The tree as rows: for each row, which of its ancestors still have siblings below (a rail runs on there).
const flatten = (node: Node, guides: boolean[] = []): TreeRow[] => {
  const { files, kids } = sorted(node)
  const total = files.length + kids.length
  const rows: TreeRow[] = []
  for (const [i, file] of files.entries()) {
    rows.push({ guides, isLast: i === total - 1, name: file.path.split('/').pop() ?? file.path, file })
  }
  for (const [i, kid] of kids.entries()) {
    const isLast = files.length + i === total - 1
    rows.push({ guides, isLast, name: `${kid.name}/` })
    rows.push(...flatten(kid, [...guides, !isLast]))
  }

  return rows
}

export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'context-files',
      description: 'Expand or collapse the loaded-instruction-files band',
    })
    await update($, isExpanded, () => options.startExpanded !== false)
    const found = await discover($)
    if (found.length > 0) {
      await update($, files, prev => (prev.length > 0 ? prev : found))
    }
    $.ui.invalidate('prompt.context')

    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if ((await read($, files)).length === 0) {
      const found = await discover($)
      if (found.length > 0) {
        await update($, files, () => found)
      }
    }
    await scan($)

    return next(e)
  })

  on('command.run', { command: 'context-files' }, async $ => {
    const was = await read($, isExpanded)
    await update($, isExpanded, () => !was)

    return { text: was ? 'Context files band collapsed.' : 'Context files band expanded.' }
  })

  // `tool.call` does not reach a plugin either, so read the session's transcript instead: each CLAUDE.md the
  // model read, in the main conversation or in a subagent's, and the ones above each file it touched.
  on('turn.complete', async ($, e, next) => {
    await scan($)

    return next(e)
  })

  on('prompt.context', async ($, e, next) => {
    const out = await next(e)
    const list = out.instructionFiles ?? e.instructionFiles ?? []
    const loaded: Loaded[] = [
      ...new Map(
        list.map(one => [
          one.path,
          {
            path: one.path,
            kind: one.kind,
            chars: one.content.length,
            parent: one.parent,
          },
        ]),
      ).values(),
    ]
    await update($, files, () => loaded)
    // prompt.context fires at the start of a conversation and after compaction or /clear;
    // lazily loaded files are re-attached after that, so start the nested list over.
    forget()
    await update($, nested, () => [])

    return out
  })

  // The engine sends the instruction files as an `instructions` attachment at the start of a conversation.
  // `prompt.context` is skipped when a higher-tier plugin bypasses ours, so read the attachment as well.
  on('prompt.attachment', { type: 'instructions' }, async ($, e, next) => {
    const found = parseBlocks(e.text)
    if (found.length > 0) {
      await update($, files, prev => [...prev.filter(one => !found.some(f => f.path === one.path)), ...found])
    }

    return next(e)
  })

  on('prompt.attachment', { type: 'nested_memory' }, async ($, e, next) => {
    const found = parseBlocks(e.text, 'project')
    if (found.length > 0) {
      await update($, nested, prev => [...prev.filter(one => !found.some(f => f.path === one.path)), ...found])
    }

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) {
      return next(e)
    }

    const ui = $.ui.resolve(e)
    const { Box, Button, Text } = ui
    const hasSvg = ui.Svg !== undefined
    const [loaded, lazy, open] = [await read($, files), await read($, nested), await read($, isExpanded)]
    // State saved before the `nested` kind became `project` keeps the old name.
    const list = [...loaded, ...lazy.filter(one => !loaded.some(f => f.path === one.path))].map(one =>
      one.kind === 'nested' ? { ...one, kind: 'project' } : one,
    )
    const total = list.reduce((sum, one) => sum + one.chars, 0)
    const groups = ORDER.map(kind => {
      const group = list.filter(one => one.kind === kind)
      return { kind, count: group.length, chars: group.reduce((a, one) => a + one.chars, 0) }
    }).filter(one => one.count > 0)
    const summary =
      list.length === 0 ? 'no instruction files loaded yet' : `${list.length} files · ~${tokens(total)} tok`

    const refreshButton = <Button key="refresh" label="↻" onPress={() => refresh($)} />
    const toggle = (
      <Box gap={1}>
        {hasSvg && icon(ui, open ? 'chevron-down' : 'chevron-right', '#9ca3af', '')}
        <Button
          key="toggle"
          label={hasSvg ? (open ? 'Collapse' : 'Expand  ') : open ? '▾ Collapse' : '▸ Expand  '}
          onPress={() => update($, isExpanded, () => !open)}
        />
      </Box>
    )

    const projectTree = tree(list.filter(one => one.kind === 'project'))
    // The tree's lines are Boxes with a background, so they run unbroken from row to row: a glyph per row
    // would not, and a Box has no per-side border.
    const RAIL = '#4b5563'
    const rail = (more: boolean) => (more ? <Box width={0.15} backgroundColor={RAIL} /> : <Box width={0.15} />)
    const treeRow = (row: TreeRow, at: number) => (
      <Box key={`${at}:${row.name}`}>
        {row.guides.map((more, i) => (
          <Box key={i} width={2}>
            {rail(more)}
          </Box>
        ))}
        <Box width={2}>
          <Box flexDirection="column" width={0.15}>
            <Box flexGrow={1} backgroundColor={RAIL} />
            <Box flexGrow={1} backgroundColor={row.isLast ? undefined : RAIL} />
          </Box>
          <Box flexDirection="column" justifyContent="center" flexGrow={1}>
            <Box height={0.1} backgroundColor={RAIL} />
          </Box>
        </Box>
        <Box gap={1}>
          {row.file !== undefined && hasSvg && icon(ui, 'file-text', COLOR.project, '')}
          {row.file !== undefined ? <Text bold>{row.name}</Text> : <Text dimColor>{row.name}</Text>}
          {row.file !== undefined && <Text dimColor>{tokens(row.file.chars)} tok</Text>}
        </Box>
      </Box>
    )

    if (!open) {
      return (
        <Box gap={2} paddingY={0.8} paddingX={0.5}>
          {toggle}
          <Text bold>CONTEXT</Text>
          <Text dimColor>{summary}</Text>
          {refreshButton}
        </Box>
      )
    }

    return (
      <Box flexDirection="column" gap={1} paddingX={0.5}>
        <Box gap={2} paddingY={0.8}>
          {toggle}
          <Text bold>CONTEXT</Text>
          <Text dimColor>{summary}</Text>
          {refreshButton}
        </Box>
        {groups.length > 0 && (
          <Box flexDirection="column" gap={1}>
            <Box gap={2}>
              {groups.map(one => (
                <Text color={COLOR[one.kind]}>
                  {one.kind} {one.count} · {tokens(one.chars)}
                </Text>
              ))}
            </Box>
          </Box>
        )}
        {groups.map(group => (
          <Box flexDirection="column">
            <Text bold color={COLOR[group.kind]}>
              {group.kind.toUpperCase()}
            </Text>
            {group.kind === 'project' ? (
              <Box flexDirection="column">
                <Text dimColor>{projectTree.root}</Text>
                {flatten(projectTree.top).map(treeRow)}
              </Box>
            ) : (
              list
                .filter(one => one.kind === group.kind)
                .map(one => {
                  const name = one.path.split('/').pop() ?? one.path
                  const dir = tidy(one.path.slice(0, one.path.length - name.length))
                  return (
                    <Box key={one.path} gap={1} hover={{ backgroundColor: '#2b3140' }}>
                      {one.parent !== undefined && icon(ui, 'corner-down-right', '#9ca3af', '↳')}
                      {hasSvg && icon(ui, 'file-text', COLOR[group.kind], '')}
                      <Text bold hover={{ color: COLOR[group.kind] }}>
                        {name}
                      </Text>
                      <Text dimColor hover={{ dimColor: false }}>
                        {tokens(one.chars)} tok
                      </Text>
                      <Text dimColor hover={{ dimColor: false }}>
                        {dir}
                      </Text>
                    </Box>
                  )
                })
            )}
          </Box>
        ))}
      </Box>
    )
  })
}
