import { expect, mock, test } from 'claude-code/testing'

const HEAD =
  'Proto Recv-Q Send-Q  Local Address  Foreign Address  (state)  rxbytes txbytes rhiwat shiwat  process:pid  state'
const socket = (at: string, who: string) =>
  `tcp4  0  0  ${at}  *.*  LISTEN  0  0  131072  131072  ${who}  00100 00000006`
const NETSTAT = [
  HEAD,
  socket('127.0.0.1.3000', 'node:11'),
  socket('*.8080', 'Some App H:12'),
  socket('*.5000', 'ControlCenter:13'),
].join('\n')
const LSOF = 'p11\ncnode\nf1\nn127.0.0.1:3000\np12\ncSome\nf1\nn*:8080\n'
const CWDS = 'p11\nfcwd\nn/Users/me/web\np12\nfcwd\nn/Users/me/api\np13\nfcwd\nn/\n'
const PS = '11 01:00 1.5 2048 node vite\n12 02:00 0.0 1024 some app\n'
const VM = 'page size of 16384 bytes\nPages active: 65536.\nPages wired down: 0.\nPages occupied by compressor: 0.\n'

const BAND = { plugin: 'localhost-servers', component: 'AbovePrompt', requestId: 'band', surface: 'desktop' } as const

// A machine in memory: which commands ran, and the files the sessions share.
const world = (on: any, given: { netstat?: string; files?: Record<string, string> } = {}) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const ran: string[] = []
  const files = new Map(Object.entries(given.files ?? {}))
  const transcript = { size: 100 }
  const answer = (argv: readonly string[]) => {
    const line = argv.join(' ')
    if (line === 'printenv HOME') return '/Users/me\n'
    if (line === 'pwd') return '/Users/me/web\n'
    if (line.includes('hw.ncpu')) return '10\n'
    if (line.includes('hw.memsize')) return String(16 * 1024 ** 3)
    if (argv[0] === 'netstat') return given.netstat ?? NETSTAT
    if (argv[0] === 'vm_stat') return VM
    if (argv[0] === 'iostat')
      return `      cpu    load average\n us sy id   1m   5m   15m\n  1  1 98  1.0 1.0 1.0\n 20  5 75  1.0 1.0 1.0\n`
    if (argv[0] === 'ioreg') return '"Device Utilization %"=7'
    if (line === 'ps -A -o %cpu=') return '50.0\n50.0\n'
    if (argv[0] === 'ps') return PS
    if (line.includes('-d cwd')) return CWDS
    if (argv[0] === 'lsof') return LSOF
    if (argv[0] === 'sh') return '"customTitle":"My session"\n'
    return ''
  }
  on('command.register', () => ({ value: { command: 'localhost-servers' } }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'me-session-id' }))
  on('process.run', (_: any, e: any) => {
    ran.push(e.argv.join(' '))
    return { value: { exitCode: 0, stdout: answer(e.argv), stderr: '' } }
  })
  on('fs.stat', () => ({ value: { kind: 'file', size: transcript.size, mtimeMs: 0, isLink: false } }))
  on('fs.write', (_: any, e: any) => {
    files.set(e.path.split('/').pop(), e.text)
    return { value: undefined }
  })
  on('fs.read', (_: any, e: any) => {
    const text = files.get(e.path.split('/').pop())
    return text === undefined ? { deny: 'missing' } : { value: text }
  })
  on('fs.list', () => ({
    value: [...files.keys()].map(name => ({ name, kind: 'file', size: 1, mtimeMs: clock.now(), isLink: false })),
  }))
  const count = (start: string) => ran.filter(one => one.startsWith(start)).length
  return { clock, ran, files, transcript, count }
}

const start = async ($: any, w: ReturnType<typeof world>) => {
  await $.session.start({ cwd: '/Users/me/web', surface: 'desktop', isInteractive: true })
  await w.clock.settle()
}
const band = async ($: any) => {
  const ui = await $.ui.mount({ ...BAND, props: { hasSurvey: false } })
  const texts = (await ui.findAll({ type: 'Text' })).map((one: any) => one.text)
  await ui.unmount()
  return texts.join(' | ')
}

test('lists servers from netstat, without daemons, under the session that owns them', async ($: any, on: any) => {
  const w = world(on)
  await start($, w)
  const text = await band($)
  expect(text).toContain('2 listening')
  expect(text).toContain(':3000')
  expect(text).toContain(':8080')
  expect(text).not.toContain(':5000')
  expect(text).toContain('Session | My session | ~/web')
  expect(text).toContain('Session | none | ~/api')
  expect(text).toContain('CPU 10% · RAM 1.0/16 GB · GPU 7%')
  expect(w.count('lsof -nP')).toBe(0)
})

test('asks lsof when netstat does not name the process', async ($: any, on: any) => {
  const w = world(on, { netstat: '' })
  await start($, w)
  expect(await band($)).toContain('2 listening')
  expect(w.count('lsof -nP')).toBe(1)
})

test('a steady machine costs few commands', async ($: any, on: any) => {
  const w = world(on)
  await start($, w)
  for (let i = 0; i < 6; i++) await w.clock.advance(4000)
  expect(w.count('netstat')).toBe(7)
  expect(w.count('lsof -a')).toBe(1)
  expect(w.count('ioreg')).toBe(1)
  expect(w.count('sh -c')).toBe(1)
  expect(w.count('ps -A')).toBe(1)
  expect(await band($)).toContain('CPU 25%')
})

test('searches only what the transcript gained', async ($: any, on: any) => {
  const w = world(on)
  w.transcript.size = 1_000_000
  await start($, w)
  w.transcript.size = 1_000_500
  await w.clock.advance(4000)
  const looks = w.ran.filter(one => one.startsWith('sh -c')).map(one => Number(one.split(' ').at(-2)))
  expect(looks).toEqual([1, 1_000_000 - 4096 + 1])
})

test('reads another session’s scan while it is fresh, and takes over when it stops', async ($: any, on: any) => {
  const theirs = {
    by: 'other',
    at: 1_000_000,
    sys: { cpu: 33, ramUsed: 2, ramTotal: 16, gpu: null },
    servers: [{ pid: 9, cmd: 'x', port: 4321, scope: 'all', cwd: '/Users/me/web', up: '1', cpu: 0, mem: 1 }],
  }
  const w = world(on, { files: { 'scan.cache': JSON.stringify(theirs) } })
  await start($, w)
  const text = await band($)
  expect(text).toContain(':4321')
  expect(text).toContain('CPU 33%')
  expect(text).toContain('Session | My session')
  expect(w.count('netstat')).toBe(0)
  await w.clock.advance(4000)
  expect(w.count('netstat')).toBe(0)
  await w.clock.advance(4000)
  expect(w.count('netstat')).toBe(1)
  expect(await band($)).toContain(':3000')
})
