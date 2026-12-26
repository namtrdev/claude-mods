import { expect, mock, test } from 'claude-code/testing'

const HOME = '/Users/me'
const APP = `${HOME}/Library/Application Support/Claude/claude-code-sessions`
const MINE = `${APP}/account/org`

const PANE = {
  plugin: 'session-search',
  component: 'Pane',
  requestId: 'claude-search',
  surface: 'desktop',
  props: {
    title: 'Claude Search',
    isFocused: true,
    bodyColumns: 120,
    placement: 'full',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const record = (id: string, title: string, at: number, isArchived = false) =>
  JSON.stringify({ sessionId: `local_${id}`, cliSessionId: id, title, isArchived, lastActivityAt: at })
const user = (content: unknown, more = {}) =>
  JSON.stringify({ type: 'user', message: { role: 'user', content }, ...more })
const claude = (text: string) =>
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } })

// A disk in memory: the app's records and the transcripts, and what was run on them.
const world = (on: any) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const ran: (readonly string[])[] = []
  const files: Record<string, string> = {
    [`${MINE}/local_aaaaaaaa-1.json`]: record('aaaaaaaa-1', 'Deploy the shop', 30),
    [`${MINE}/local_bbbbbbbb-2.json`]: record('bbbbbbbb-2', 'Tìm phiên cũ', 20),
    [`${MINE}/local_cccccccc-3.json`]: record('cccccccc-3', 'Old deploy notes', 10, true),
    [`${APP}/other/org/local_dddddddd-4.json`]: record('dddddddd-4', 'Deploy of another account', 40),
    [`${HOME}/.claude/projects/p/aaaaaaaa-1.jsonl`]: [
      user('please check the Redis cache'),
      claude(`${'long lead '.repeat(10)}the REDIS cache is cold ${'and more '.repeat(40)}`),
      user('redis in a note the app wrote', { isMeta: true }),
      user('<system-reminder>redis reminder</system-reminder>thanks'),
    ].join('\n'),
    [`${HOME}/.claude/projects/p/bbbbbbbb-2.jsonl`]: user([{ type: 'text', text: 'một tin\nnhắn cũ' }]),
    [`${HOME}/.claude/projects/p/cccccccc-3.jsonl`]: claude('redis was here once'),
    [`${HOME}/.claude/projects/p/dddddddd-4.jsonl`]: claude('redis elsewhere'),
  }
  const failing = { open: false, limit: Infinity }
  on('command.register', () => ({ value: { command: 'claude-search' } }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'aaaaaaaa-1' }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('fs.read', (_: any, e: any) => ({ value: files[e.path] }))
  on('process.run', (_: any, { argv }: any) => {
    ran.push(argv)
    const done = (stdout: string, exitCode = 0, stderr = '') => ({ value: { exitCode, stdout, stderr } })
    if (argv[0] === 'printenv') return done(`${HOME}\n`)
    if (argv[0] === 'open') return failing.open ? done('', 1, 'no app') : done('')
    if (argv[2].includes('stat -f')) {
      return done(
        Object.entries(files)
          .map(([path, text]) => `1 ${text.length} ${path}`)
          .join('\n'),
      )
    }
    // What the perl script prints for each `from path` pair, cut off at the output's limit.
    let out = ''
    for (let i = 3; i < argv.length; i += 2) {
      const [from, path] = [Number(argv[i]), argv[i + 1]]
      out += `@${path}\n`
      let at = 0
      for (const line of files[path]!.split('\n')) {
        const row = JSON.parse(line)
        const content = row.message.content
        const texts = typeof content === 'string' ? [content] : content.map((one: any) => one.text)
        if (at >= from && row.isMeta !== true)
          out += `${at}:${texts.map((one: string) => JSON.stringify(one)).join(',')}\n`
        at += line.length + 1
      }
    }
    const isStdoutTruncated = out.length > failing.limit
    return { value: { exitCode: 0, stdout: out.slice(0, failing.limit), stderr: '', isStdoutTruncated } }
  })
  // The transcripts read so far, by the first letter of their session.
  const reads = () =>
    ran
      .filter(argv => argv[0] === 'perl')
      .flatMap(argv => argv.filter(one => one.endsWith('.jsonl')).map(one => one.split('/').pop()![0]!))
      .sort()
      .join('')
  return { clock, ran, files, failing, reads }
}

const runCommand = ($: any, args: string) => $.command.run({ command: 'claude-search', args } as any)
const open = async ($: any, args: string) => {
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await runCommand($, args)
}
const rowsOf = async (ui: any) => {
  const buttons = await ui.findAll({ type: 'Button' })
  return buttons.map((one: any) => one.key as string).filter((key: string) => key.startsWith('open:'))
}

test('finds messages and titles, newest session first, in this account only', async ($, on) => {
  const w = world(on)
  await open($, 'deploy')
  await w.clock.settle()
  const ui = await $.ui.mount(PANE)
  expect(await rowsOf(ui)).toEqual(['open:local_aaaaaaaa-1', 'open:local_cccccccc-3'])

  await ui.press({ key: 'mode:messages' })
  expect(await rowsOf(ui)).toEqual([])
  await ui.unmount()
})

test('shows the newest matching message, the words marked', async ($, on) => {
  const w = world(on)
  await open($, 'redis')
  await w.clock.settle()
  const ui = await $.ui.mount(PANE)
  const marks = (await ui.findAll({ type: 'Text', text: /^redis$/i })).map((one: any) => one.text)
  // Claude's later message, not the person's earlier one, the app's note or the reminder.
  expect(marks).toEqual(['REDIS', 'redis'])
  const row = await ui.find({ type: 'Text', text: /cache is cold/ })
  expect(row?.text.startsWith('…')).toBe(true)
  expect(row?.text.endsWith('…')).toBe(true)
  await ui.unmount()
})

test('titles only leaves messages out, and the filters keep active or archived ones', async ($, on) => {
  const w = world(on)
  await open($, 'redis')
  await w.clock.settle()
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'filter:archived' })
  expect(await rowsOf(ui)).toEqual(['open:local_cccccccc-3'])
  await ui.press({ key: 'filter:active' })
  expect(await rowsOf(ui)).toEqual(['open:local_aaaaaaaa-1'])
  await ui.press({ key: 'mode:titles' })
  expect(await rowsOf(ui)).toEqual([])
  await ui.unmount()
})

test('matches Vietnamese in either Unicode form, across a line break', async ($, on) => {
  const w = world(on)
  await open($, 'TIN NHẮN'.normalize('NFD'))
  await w.clock.settle()
  const ui = await $.ui.mount(PANE)
  expect(await rowsOf(ui)).toEqual(['open:local_bbbbbbbb-2'])
  await ui.unmount()
})

test('a click opens the session in the app, and says so when it cannot', async ($, on) => {
  const w = world(on)
  await open($, 'deploy')
  await w.clock.settle()
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'open:local_aaaaaaaa-1' })
  expect(w.ran.at(-1)).toEqual(['open', 'claude://claude.ai/epitaxy/local_aaaaaaaa-1'])
  w.failing.open = true
  await ui.press({ key: 'open:local_aaaaaaaa-1' })
  expect((await ui.find({ type: 'Text', text: /Could not open/ }))?.text).toContain('no app')
  await ui.unmount()
})

test('reads a transcript again only when it grew, and finds what was added', async ($, on) => {
  const w = world(on)
  await open($, 'redis')
  await w.clock.settle()
  expect(w.reads()).toBe('abc') // the other account's is never read

  await w.clock.advance(10_000)
  const path = `${HOME}/.claude/projects/p/bbbbbbbb-2.jsonl`
  w.files[path] += `\n${claude('redis at last')}`
  await runCommand($, 'redis')
  await w.clock.settle()
  expect(w.reads()).toBe('abbc')
  const ui = await $.ui.mount(PANE)
  expect(await rowsOf(ui)).toHaveLength(3)
  await ui.unmount()
})

test('opening the pane reads the disk, so typing answers from memory at once', async ($, on) => {
  const w = world(on)
  await open($, '')
  await w.clock.settle()
  expect(w.reads()).toBe('abc')

  const ui = await $.ui.mount(PANE)
  const before = w.ran.length
  await ui.input({ key: 'query', text: 'redis', kind: 'change' })
  await w.clock.settle()
  expect(await rowsOf(ui)).toEqual(['open:local_aaaaaaaa-1', 'open:local_cccccccc-3'])
  expect(w.ran.length).toBe(before)
  await ui.input({ key: 'query', text: '', kind: 'change' })
  await w.clock.settle()
  expect(await rowsOf(ui)).toEqual([])
  await ui.unmount()
})

test('goes on where the output of a read was cut', async ($, on) => {
  const w = world(on)
  w.failing.limit = 700
  await open($, 'redis')
  await w.clock.settle()
  const ui = await $.ui.mount(PANE)
  expect(await rowsOf(ui)).toEqual(['open:local_aaaaaaaa-1', 'open:local_cccccccc-3'])
  expect(await ui.find({ type: 'Text', text: /cache is cold/ })).toBeDefined()
  await ui.unmount()
})
