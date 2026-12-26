import { expect, mock, test } from 'claude-code/testing'

// Needs an engine whose `$.session.messages` takes `last` and `after`: 2.1.358 does, 2.1.310 refuses them.
const BAND = { plugin: 'context-files', component: 'AbovePrompt', requestId: 'band', surface: 'desktop' } as const
const ROOT = '/Users/me/app'
type Use = { tool: string; input: Record<string, unknown>; text?: string; agentId?: string }
type Row = { role: string; text: string; toolUses: Use[]; uuid?: string }

// A conversation in memory, and what the mod asked of it.
const world = async ($: any, on: any) => {
  mock.clock(on)
  const talks: Record<string, Row[]> = { '': [] }
  const asked: { agentId?: string; last?: number; after?: string }[] = []
  const walks: string[] = []
  const nestedIn = new Map<string, string>([['/api', 'x'.repeat(400)]])
  const add = (use: Use, agentId = '') => {
    const rows = (talks[agentId] ??= [])
    rows.push({
      role: 'assistant',
      text: '',
      toolUses: [use],
      uuid: `${agentId}#${rows.length}`,
    })
  }
  on('command.register', () => ({ value: { command: 'context-files' } }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('prompt.context', (_: any, e: any) => ({ blocks: e.blocks }))
  on('session.cwd', () => ({ value: ROOT }))
  on('session.root', () => ({ value: ROOT }))
  on('fs.read', () => ({ deny: 'missing' }))
  on('fs.ancestors', (_: any, e: any) => {
    if (e.of === undefined) return { value: [] }
    const dir = e.of.replace(/\/_$/, '')
    walks.push(dir)
    return {
      value: [...nestedIn]
        .filter(([at]) => `${dir}/`.startsWith(`${ROOT}${at}/`))
        .map(([at, content]) => {
          const path = `${ROOT}${at}/CLAUDE.md`
          return { dir: `${ROOT}${at}`, name: 'CLAUDE.md', content, parts: [{ path, content }] }
        }),
    }
  })
  on('session.messages', (_: any, e: any) => {
    asked.push({ agentId: e.agentId, last: e.last, after: e.after })
    const rows = talks[e.agentId ?? ''] ?? []
    if (e.after === undefined) return { value: rows }
    const at = rows.findIndex(one => one.uuid === e.after)
    return { value: at < 0 ? { deny: 'gone' } : rows.slice(at + 1) }
  })
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  const turn = () => $.turn.complete({ answer: '' })
  const band = async () => {
    const ui = await $.ui.mount({ ...BAND, props: { hasSurvey: false } })
    const text = (await ui.findAll({ type: 'Text' })).map((one: any) => one.text).join(' | ')
    await ui.unmount()
    return text
  }
  return { talks, asked, walks, nestedIn, add, turn, band }
}
const read = (path: string, text = 'ok'): Use => ({ tool: 'Read', input: { file_path: `${ROOT}${path}` }, text })

test('shows the nested file above a file the model read', async ($: any, on: any) => {
  const w = await world($, on)
  w.add(read('/api/a.ts'))
  await w.turn()
  const text = await w.band()
  expect(text).toContain('1 files · ~100 tok')
  expect(text).toContain('CLAUDE.md')
})

test('a later turn reads only the new rows and walks only new folders', async ($: any, on: any) => {
  const w = await world($, on)
  w.add(read('/api/a.ts'))
  await w.turn()
  w.add(read('/api/b.ts'))
  w.add(read('/web/c.ts'))
  await w.turn()
  expect(w.asked.map(one => one.after)).toEqual([undefined, '#0'])
  expect(w.walks).toEqual([`${ROOT}/api`, `${ROOT}/web`])
})

test('a call still running is read again once answered', async ($: any, on: any) => {
  const w = await world($, on)
  w.add(read('/x.ts'))
  w.add({ tool: 'Read', input: { file_path: `${ROOT}/web/CLAUDE.md` } })
  await w.turn()
  expect(await w.band()).toContain('no instruction files')
  w.talks['']![1]!.toolUses[0]!.text = 'y'.repeat(800)
  await w.turn()
  expect(await w.band()).toContain('1 files · ~200 tok')
})

test('a subagent’s reads count, each read on from where it was', async ($: any, on: any) => {
  const w = await world($, on)
  w.add({ tool: 'Agent', input: {}, text: 'done', agentId: 'a1' })
  w.add(read('/api/a.ts'), 'a1')
  await w.turn()
  expect(await w.band()).toContain('1 files')
  await w.turn()
  expect(w.asked.at(-1)).toEqual({ agentId: 'a1', last: undefined, after: 'a1#0' })
})

test('starts over when the row it read to is gone, and after a compaction', async ($: any, on: any) => {
  const w = await world($, on)
  w.add(read('/api/a.ts'))
  await w.turn()
  w.talks[''] = []
  w.add(read('/web/c.ts'))
  w.talks['']![0]!.uuid = 'new'
  await w.turn()
  expect(w.asked.at(-1)!.last).toBe(600)
  await $.prompt.context({ blocks: [], instructionFiles: [] })
  expect(await w.band()).toContain('no instruction files')
  w.add(read('/api/a.ts'))
  await w.turn()
  expect(await w.band()).toContain('1 files')
})

test('an instructions file the model writes is found under folders already walked', async ($: any, on: any) => {
  const w = await world($, on)
  w.add(read('/web/c.ts'))
  await w.turn()
  w.nestedIn.set('/web', 'z'.repeat(40))
  w.add({ tool: 'Write', input: { file_path: `${ROOT}/web/CLAUDE.md` }, text: 'ok' })
  await w.turn()
  expect(await w.band()).toContain('1 files · ~10 tok')
})
