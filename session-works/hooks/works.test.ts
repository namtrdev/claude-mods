import { expect, mock, test } from 'claude-code/testing'

const APP = '/Users/me/Library/Application Support/Claude/claude-code-sessions'
const PANE = {
  plugin: 'session-works',
  component: 'Pane',
  requestId: 'claude-works',
  surface: 'desktop',
  props: {
    title: 'Claude Works',
    isFocused: true,
    bodyColumns: 120,
    placement: 'full',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

type Record = { sessionId: string; cliSessionId: string; title: string; isArchived: boolean; lastActivityAt: number }
const record = (id: string, title: string, lastActivityAt: number, isArchived = false): Record => ({
  sessionId: `local_${id}`,
  cliSessionId: id,
  title,
  isArchived,
  lastActivityAt,
})

// The app in memory: its records, its archive tools, and the store that outlives a session.
const world = (on: any, given: { store?: string[]; refuses?: string; takes?: number } = {}) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const ran: (readonly string[])[] = []
  const calls: unknown[] = []
  const store = new Set(given.store ?? [])
  const records: { [path: string]: Record } = {
    [`${APP}/me/org/local_a.json`]: record('aaaaaaaa-1', 'Older work', 10),
    [`${APP}/me/org/local_b.json`]: record('bbbbbbbb-2', 'Newer work', 20),
    [`${APP}/me/org/local_c.json`]: record('cccccccc-3', 'Put away', 30, true),
    [`${APP}/other/org/local_d.json`]: record('dddddddd-4', 'Another account', 40),
  }
  let stamp = 1
  on('command.register', () => ({ value: { command: 'claude-works' } }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'aaaaaaaa-1' }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('store.keys', () => ({ value: [...store] }))
  on('store.set', (_: any, e: any) => {
    store.add(e.key)
    return { value: undefined }
  })
  on('store.delete', (_: any, e: any) => {
    store.delete(e.key)
    return { value: undefined }
  })
  on('fs.read', (_: any, e: any) => ({ value: JSON.stringify(records[e.path]) }))
  on('process.run', (_: any, { argv }: any) => {
    ran.push(argv)
    const stdout = argv[0] === 'sh' ? Object.keys(records).map(path => `${stamp} 1 ${path}`) : []
    return { value: { exitCode: 0, stdout: stdout.join('\n'), stderr: '' } }
  })
  on('mcp.call', async (_: any, e: any) => {
    calls.push([e.server, e.tool, e.args])
    if (given.takes !== undefined) await clock.sleep(given.takes)
    if (given.refuses !== undefined) {
      return { value: { content: [{ type: 'text', text: given.refuses }], isError: true } }
    }
    const one = Object.values(records).find(r => r.sessionId === e.args.session_id)!
    one.isArchived = e.tool === 'archive_session'
    stamp++
    return { value: { content: [{ type: 'text', text: 'ok' }], isError: false } }
  })
  return { clock, ran, calls, store }
}

const open = async ($: any, w: ReturnType<typeof world>) => {
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'claude-works', args: '' })
  await w.clock.settle()
  return $.ui.mount(PANE)
}
// The desktop draws an action as a link.
const act = (ui: any, key: string) => ui.press({ key, link: { href: 'https://claude.ai/code' } })
const rowsOf = async (ui: any) => {
  const buttons = await ui.findAll({ type: 'Button' })
  return buttons
    .map((one: any) => one.key as string)
    .filter((key: string) => key.startsWith('open:'))
    .map((key: string) => key.slice('open:local_'.length, 'open:local_'.length + 1))
    .join('')
}
const struck = async (ui: any) => {
  const texts = await ui.findAll({ type: 'Text' })
  return texts.filter((one: any) => one.props.strikethrough === true).map((one: any) => one.text)
}

test('starts with the active sessions, newest first, of this account only; the filters change that', async ($, on) => {
  const w = world(on)
  const ui = await open($, w)
  expect(await rowsOf(ui)).toBe('ba')
  await ui.press({ key: 'filter:archived' })
  expect(await rowsOf(ui)).toBe('c')
  await ui.press({ key: 'filter:all' })
  expect(await rowsOf(ui)).toBe('cba')
  await ui.unmount()
})

test('strikes through and fades the whole line of an archived or done session', async ($, on) => {
  const w = world(on, { store: ['done:local_aaaaaaaa-1'] })
  const ui = await open($, w)
  await ui.press({ key: 'filter:all' })
  expect(await struck(ui)).toEqual(['Archived', 'cccccccc', 'Put away', 'Done', 'aaaaaaaa', 'Older work'])
  const title = await ui.find({ type: 'Text', text: 'Older work' })
  expect(title?.props.color).toBe('subtle')
  await ui.unmount()
})

test('Done is kept in the store, leaves the session active, and can be undone', async ($, on) => {
  const w = world(on)
  const ui = await open($, w)
  await act(ui, 'done:local_bbbbbbbb-2')
  expect([...w.store]).toEqual(['done:local_bbbbbbbb-2'])
  expect(await rowsOf(ui)).toBe('ba')
  expect(await struck(ui)).toEqual(['Done', 'bbbbbbbb', 'Newer work'])
  await act(ui, 'done:local_bbbbbbbb-2')
  expect([...w.store]).toEqual([])
  expect(await struck(ui)).toEqual([])
  await ui.unmount()
})

test('Archive asks the app, and the list follows its record', async ($, on) => {
  const w = world(on)
  const ui = await open($, w)
  await act(ui, 'archive:local_bbbbbbbb-2')
  await w.clock.settle()
  expect(w.calls).toEqual([['ccd_session_mgmt', 'archive_session', { session_id: 'local_bbbbbbbb-2' }]])
  expect(await rowsOf(ui)).toBe('a')
  await ui.press({ key: 'filter:archived' })
  expect(await rowsOf(ui)).toBe('cb')
  await act(ui, 'archive:local_bbbbbbbb-2')
  await w.clock.settle()
  expect(await rowsOf(ui)).toBe('c')
  await ui.unmount()
})

test('shows why the app would not archive', async ($, on) => {
  const w = world(on, { refuses: 'the session is still working' })
  const ui = await open($, w)
  const press = act(ui, 'archive:local_bbbbbbbb-2')
  await w.clock.settle()
  await w.clock.advance(300)
  await w.clock.advance(1000)
  await press
  expect(await rowsOf(ui)).toBe('ba')
  expect((await ui.find({ type: 'Text', text: /Could not archive/ }))?.text).toContain('still working')
  await ui.unmount()
})

test('a click on the line opens the session; a click on an action does not', async ($, on) => {
  const w = world(on)
  const ui = await open($, w)
  await act(ui, 'done:local_bbbbbbbb-2')
  expect(w.ran.some(argv => argv[0] === 'open')).toBe(false)
  await ui.press({ key: 'open:local_bbbbbbbb-2' })
  expect(w.ran.at(-1)).toEqual(['open', 'claude://claude.ai/epitaxy/local_bbbbbbbb-2'])
  await ui.unmount()
})

test('the action reads ... while the app archives, and a second click asks nothing more', async ($, on) => {
  const w = world(on, { takes: 500 })
  const ui = await open($, w)
  const label = async () => (await ui.find({ key: 'archive:local_bbbbbbbb-2' }))?.props.text.match(/\[(.*)\]/)[1]
  expect(await label()).toBe('Archive')
  const press = act(ui, 'archive:local_bbbbbbbb-2')
  await w.clock.settle()
  expect(await label()).toBe('...')
  await act(ui, 'archive:local_bbbbbbbb-2')
  await w.clock.settle()
  expect(w.calls.length).toBe(1)

  await w.clock.advance(500)
  await press
  await ui.press({ key: 'filter:archived' })
  expect(await label()).toBe('Restore')
  await ui.unmount()
})

test('in the terminal the actions are buttons', async ($, on) => {
  const w = world(on)
  await (await open($, w)).unmount()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'done:local_bbbbbbbb-2' })
  expect([...w.store]).toEqual(['done:local_bbbbbbbb-2'])
  await ui.unmount()
})
