import { expect, mock, test } from 'claude-code/testing'

// Files in memory; a Write or Edit that reaches the engine changes them.
const world = (on: any, given: Record<string, string> = {}) => {
  mock.clock(on)
  const files = new Map(Object.entries(given))
  const reads: string[] = []
  const written: { key: string; size: number }[] = []
  on('command.register', () => ({ value: { command: 'undo-turn' } }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
  on('fs.read', (_: any, e: any) => {
    reads.push(e.path)
    const text = files.get(e.path)
    return text === undefined ? { deny: 'missing' } : { value: text }
  })
  on('fs.write', (_: any, e: any) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('state.set', (_: any, e: any, next: any) => {
    written.push({ key: e.key, size: JSON.stringify(e.value).length })
    return next(e)
  })
  on('tool.call', (_: any, e: any) => {
    if (e.tool === 'Write') files.set(e.file_path, e.content)
    return { result: {} }
  })
  return { files, reads, written }
}
const write = ($: any, path: string, content: string) => $.tool.call({ tool: 'Write', file_path: path, content })
const run = async ($: any, command: string) => (await $.command.run({ command, args: '' })).text as string

test('undo puts back every file the last turn changed, and names the ones it created', async ($: any, on: any) => {
  const w = world(on, { '/a': 'old a', '/b': 'old b', '/empty': '' })
  await $.prompt.submit({ text: 'change them' })
  await write($, '/a', 'new a')
  await write($, '/a', 'newer a')
  await write($, '/b', 'new b')
  await write($, '/empty', 'filled')
  await write($, '/c', 'created')
  expect(await run($, 'checkpoints')).toBe('#1 "change them": a, b, empty, c')
  const said = await run($, 'undo-turn')
  expect(said).toContain('Restored 3: /a, /b, /empty')
  expect(said).toContain('left in place (delete them yourself): /c')
  expect([...w.files.values()]).toEqual(['old a', 'old b', '', 'created'])
  expect(await run($, 'undo-turn')).toContain('Nothing to undo')
})

test('undo walks back turn by turn', async ($: any, on: any) => {
  const w = world(on, { '/a': 'one' })
  for (const next of ['two', 'three']) {
    await $.prompt.submit({ text: next })
    await write($, '/a', next)
  }
  await run($, 'undo-turn')
  expect(w.files.get('/a')).toBe('two')
  await run($, 'undo-turn')
  expect(w.files.get('/a')).toBe('one')
})

test('two edits of one file at the same time save it once', async ($: any, on: any) => {
  const w = world(on, { '/a': 'old' })
  await $.prompt.submit({ text: 'x' })
  await Promise.all([write($, '/a', 'n1'), write($, '/a', 'n2')])
  expect(w.reads).toEqual(['/a'])
  await run($, 'undo-turn')
  expect(w.files.get('/a')).toBe('old')
})

test('tools that change no file save nothing', async ($: any, on: any) => {
  const w = world(on, { '/a': 'old' })
  await $.prompt.submit({ text: 'x' })
  const before = w.written.length
  await $.tool.call({ tool: 'Read', file_path: '/a' })
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(w.reads).toEqual([])
  expect(w.written.length).toBe(before)
})

test('saving a file writes that file, not the ones saved before', async ($: any, on: any) => {
  const big = 'x'.repeat(100_000)
  const w = world(on, Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`/f${i}`, big])))
  await $.prompt.submit({ text: 'x' })
  for (let i = 0; i < 7; i++) await write($, `/f${i}`, 'n')
  w.written.length = 0
  await write($, '/f7', 'n')
  expect(w.written.reduce((sum, one) => sum + one.size, 0)).toBeLessThan(105_000)
})

test(
  'past the storage limit the oldest turn goes, and its text with it',
  { options: { maxMegabytes: 0.1 } },
  async ($: any, on: any) => {
    const w = world(on, { '/a': 'a'.repeat(60_000), '/b': 'b'.repeat(60_000) })
    await $.prompt.submit({ text: 'first' })
    await write($, '/a', 'n')
    await $.prompt.submit({ text: 'second' })
    w.written.length = 0
    await write($, '/b', 'n')
    expect(await run($, 'checkpoints')).toBe('#2 "second": b')
    expect(w.written.filter(one => one.key === 'originals').map(one => one.size)).toEqual([60_002, 2])
  },
)
