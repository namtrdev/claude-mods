import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import { icon } from './icons'

import type { Server, Sys } from '../types'

const servers = atom({ plugin: 'localhost-servers', key: 'servers' } as const, [])
const sys = atom({ plugin: 'localhost-servers', key: 'sys' } as const, { cpu: 0, ramUsed: 0, ramTotal: 0, gpu: null })
const isExpanded = atom({ plugin: 'localhost-servers', key: 'isExpanded' } as const, true)

const POLL_MS = 4000
const FRESH_MS = 20000
const HEARTBEAT_MS = 8000 // well inside FRESH_MS, so a live session never looks gone
const GPU_MS = 30000 // `ioreg` costs more than the rest of a poll together, and the figure is only a guide
const CWD_MS = 60000 // a process rarely changes folder after it starts to listen
const SHARED_FRESH_MS = 6000 // one missed poll: past it another session takes over the scan
const LOCAL = /^(127\.0\.0\.1|\[::1\]|localhost)$/

// lsof -F output: p<pid>, c<command>, then one n<host:port> per listening socket.
const parseListeners = (out: string) => {
  const found: { pid: number; cmd: string; port: number; scope: 'local' | 'all' }[] = []
  let pid = 0
  let cmd = ''
  for (const line of out.split('\n')) {
    const tag = line[0]
    const rest = line.slice(1)
    if (tag === 'p') pid = Number(rest)
    else if (tag === 'c') cmd = rest
    else if (tag === 'n') {
      const at = rest.lastIndexOf(':')
      const port = Number(rest.slice(at + 1))
      if (at > 0 && port > 0 && !found.some(f => f.pid === pid && f.port === port)) {
        found.push({ pid, cmd, port, scope: LOCAL.test(rest.slice(0, at)) ? 'local' : 'all' })
      }
    }
  }
  return found
}

// `netstat -anvW -p tcp` names the process of every socket for a tenth of what `lsof` costs. Undefined when the output
// is not the one expected (another macOS version, or nothing at all): the caller then asks `lsof`.
const parseNetstat = (out: string) => {
  if (!/\bprocess:pid\b/.test(out)) return undefined
  const found: ReturnType<typeof parseListeners> = []
  for (const line of out.split('\n')) {
    const m = line.match(/^tcp\S*\s+\d+\s+\d+\s+(\S+)\.(\d+)\s+\S+\s+LISTEN\s+\d+\s+\d+\s+\d+\s+\d+\s+(.+?):(\d+)\s/)
    if (!m) continue
    const [host, port, cmd, pid] = [m[1]!, Number(m[2]), m[3]!, Number(m[4])]
    if (port > 0 && !found.some(f => f.pid === pid && f.port === port)) {
      found.push({ pid, cmd, port, scope: host === '::1' || LOCAL.test(host) ? 'local' : 'all' })
    }
  }
  return found
}

// `iostat -c 2` prints two `us sy id …` lines: the average since the machine started, then the second just measured.
const parseIostat = (text: string) => {
  const lines = [...text.matchAll(/^\s*\d+\s+\d+\s+(\d+)\s+[\d.]+\s+[\d.]+\s+[\d.]+\s*$/gm)]
  return lines.length < 2 ? undefined : 100 - Number(lines[1]![1])
}

const parseCwds = (out: string) => {
  const map = new Map<number, string>()
  let pid = 0
  for (const line of out.split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1))
    else if (line[0] === 'n') map.set(pid, line.slice(1))
  }
  return map
}

const parseUptimes = (out: string) => {
  const map = new Map<number, { up: string; cpu: number; mem: number; command: string }>()
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\S+)\s+(\S+)\s+(\d+)\s+(.*)$/)
    if (m) map.set(Number(m[1]), { up: m[2] ?? '', cpu: Number(m[3]), mem: Number(m[4]) / 1024, command: m[5] ?? '' })
  }
  return map
}

// vm_stat counts pages; "used" is what Activity Monitor adds up as app, wired and compressed memory.
const parseSys = (vm: string, cpu: number, gpu: number | null, total: number): Sys => {
  const page = Number(vm.match(/page size of (\d+)/)?.[1] ?? 16384)
  const pages = (name: string) => Number(vm.match(new RegExp(`${name}:\\s+(\\d+)`))?.[1] ?? 0)
  const used = (pages('Pages active') + pages('Pages wired down') + pages('Pages occupied by compressor')) * page

  return {
    cpu: Math.min(100, cpu),
    ramUsed: used / 1024 ** 3,
    ramTotal: total / 1024 ** 3,
    gpu,
  }
}

// What the scanning session writes for the others: the servers with their full folders, before each session is named.
type Shared = { by: string; at: number; sys: Sys; servers: Server[] }

const tilde = (path: string, home: string) => (path.startsWith(home) ? `~${path.slice(home.length)}` : path)

// When a server was last stopped from here: a scan begun before that still lists it.
let changedAt = 0

// Re-check the pid still runs the command that was listed, so a reused pid is never signalled.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function signal($: any, s: Server, sig: 'TERM' | 'KILL') {
  const ps = await $.process.run(['ps', '-o', 'command=', '-p', String(s.pid)])
  if (ps.stdout.trim() !== s.cmd) return $.ui.toast(`:${s.port} changed, not signalled`)
  await $.process.run(['kill', `-${sig}`, String(s.pid)])
  await update($, servers, (prev: Server[]) => prev.filter(one => one.pid !== s.pid))
  changedAt = await $.clock.now()
  $.ui.toast(`${sig === 'TERM' ? 'Stopped' : 'Terminated'} :${s.port} (pid ${s.pid})`)
}

// "/path/node /path/.bin/vite --port 3000" -> "node vite"
function label(cmd: string) {
  return cmd
    .split(' ')
    .filter(t => !t.startsWith('-'))
    .slice(0, 2)
    .map(t => t.split('/').pop())
    .join(' ')
}

// Cells are sized by Box width, not by padding: the desktop surface draws a proportional font.

// "~/Desktop/journey/portfolio/web" -> "…/portfolio/web"
function shortPath(path: string) {
  const parts = path.split('/').filter(Boolean)
  return parts.length <= 2 ? path : `…/${parts.slice(-2).join('/')}`
}

// Every column but PROCESS has a fixed width, and so has the ACTION cell. PROCESS takes what is left of the
// band, so a row always fills it and a long command is cut with an ellipsis.
const COLS: { name: string; width?: number }[] = [
  { name: 'PORT', width: 9 },
  { name: 'PROCESS' },
  { name: 'PID', width: 10 },
  { name: 'UPTIME', width: 12 },
  { name: 'CPU', width: 8 },
  { name: 'RAM', width: 10 },
]
const ACTION_WIDTH = 26

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'localhost-servers',
      description: 'Expand or collapse the localhost servers band',
    })

    const home = (await $.process.run(['printenv', 'HOME'])).stdout.trim()
    const dir = `${home}/.claude/localhost-servers`
    const id = await $.session.id()
    const cwd = (await $.process.run(['pwd'])).stdout.trim()
    const cores = Number((await $.process.run(['sysctl', '-n', 'hw.ncpu'])).stdout) || 1
    const total = Number((await $.process.run(['sysctl', '-n', 'hw.memsize'])).stdout) || 0
    const transcript = `${home}/.claude/projects/${cwd.replace(/[^A-Za-z0-9]/g, '-')}/${id}.jsonl`
    const shared = `${dir}/scan.cache` // not `.json`: those are the sessions' heartbeats
    let busy = false

    // The session's name is the last customTitle in its transcript; the id stands in until it has one. A transcript
    // only grows, so after the first look only what was added since is searched, and nothing while its size stands.
    let title = id.slice(0, 8)
    let searchedTo = 0
    const readTitle = async () => {
      const size = await $.fs.stat(transcript).then(
        one => one.size,
        () => 0,
      )
      if (size === searchedTo) return
      // Start a little early: the last look may have ended inside a line.
      const from = size > searchedTo ? Math.max(0, searchedTo - 4096) : 0
      const named = await $.process.run([
        'sh',
        '-c',
        'tail -c "+$1" "$2" | grep -o \'"customTitle":"[^"]*"\' | tail -n 1',
        'sh',
        String(from + 1),
        transcript,
      ])
      title = named.stdout.trim().slice(15, -1) || title
      searchedTo = size
    }

    let beatAt = 0
    let beatTitle = ''
    const heartbeat = async (now: number) => {
      await readTitle()
      if (title === beatTitle && now - beatAt < HEARTBEAT_MS) return
      // One file per session, so concurrent sessions never write the same file.
      await $.fs.write(`${dir}/${id}.json`, JSON.stringify({ id, title, cwd, at: now }))
      beatAt = now
      beatTitle = title
    }

    // The CPU's load over one second, measured beside the poll for the next one to show: cheaper than a `ps` over
    // every process, which still answers the first poll, and wherever iostat does not.
    let load: { cpu: number; at: number } | undefined
    const measureCpu = async () => {
      const out = await $.process.run(['iostat', '-w', '1', '-c', '2', '-n', '0'])
      const cpu = parseIostat(out.stdout)
      if (cpu !== undefined) load = { cpu, at: await $.clock.now() }
    }
    const readCpu = async (now: number) => {
      void measureCpu().catch(() => undefined)
      if (load !== undefined && now - load.at < 3 * POLL_MS) return load.cpu
      const all = await $.process.run(['ps', '-A', '-o', '%cpu='])
      return all.stdout.split('\n').reduce((a, n) => a + (Number(n) || 0), 0) / cores
    }

    let gpu: number | null = null
    let gpuAt = -Infinity
    const readGpu = async (now: number) => {
      if (now - gpuAt < GPU_MS) return gpu
      const io = await $.process.run(['ioreg', '-r', '-d', '1', '-c', 'IOAccelerator'])
      const used = io.stdout.match(/"Device Utilization %"=(\d+)/)?.[1]
      gpu = used === undefined ? null : Number(used)
      gpuAt = now
      return gpu
    }

    const listeners = async () => {
      const sockets = await $.process.run(['netstat', '-anvW', '-p', 'tcp'])
      const found = parseNetstat(sockets.stdout)
      if (found !== undefined) return found
      return parseListeners((await $.process.run(['lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn'])).stdout)
    }

    // Folders by pid and name, asked for again when a process not seen before listens, and once a minute.
    let cwds = new Map<string, string>()
    let cwdsAt = 0
    const cwdsOf = async (found: { pid: number; cmd: string }[], now: number) => {
      const key = (one: { pid: number; cmd: string }) => `${one.pid}:${one.cmd}`
      if (found.some(one => !cwds.has(key(one))) || now - cwdsAt >= CWD_MS) {
        const pids = [...new Set(found.map(one => one.pid))].join(',')
        const out = await $.process.run(['lsof', '-a', '-d', 'cwd', '-Fpn', '-p', pids])
        const byPid = parseCwds(out.stdout)
        cwds = new Map(found.map(one => [key(one), byPid.get(one.pid) ?? '/']))
        cwdsAt = now
      }
      return (one: { pid: number; cmd: string }) => cwds.get(key(one)) ?? '/'
    }

    const look = async (now: number): Promise<Shared> => {
      const [vm, cpu, gpuNow, all] = await Promise.all([
        $.process.run(['vm_stat']),
        readCpu(now),
        readGpu(now),
        listeners(),
      ])
      const cwdOf = all.length === 0 ? () => '/' : await cwdsOf(all, now)
      // System daemons run from "/"; a dev server runs from its project.
      const found = all.map(f => ({ ...f, cwd: cwdOf(f) })).filter(f => f.cwd !== '/')
      const pids = [...new Set(found.map(f => f.pid))].join(',')
      const ps =
        pids === '' ? '' : (await $.process.run(['ps', '-o', 'pid=,etime=,%cpu=,rss=,command=', '-p', pids])).stdout
      const psOf = parseUptimes(ps)
      return {
        by: id,
        at: now,
        sys: parseSys(vm.stdout, cpu, gpuNow, total),
        servers: found
          .map(f => ({
            pid: f.pid,
            cmd: psOf.get(f.pid)?.command ?? f.cmd,
            port: f.port,
            scope: f.scope,
            cwd: f.cwd,
            up: psOf.get(f.pid)?.up ?? '',
            cpu: psOf.get(f.pid)?.cpu ?? 0,
            mem: psOf.get(f.pid)?.mem ?? 0,
          }))
          .sort((a, b) => a.port - b.port),
      }
    }

    // One session looks and writes what it saw; the others read that. No lock: when two look at once the last write
    // names the one that goes on, and the other reads from its next poll.
    const lookOrRead = async (now: number): Promise<Shared> => {
      try {
        const seen = JSON.parse(await $.fs.read(shared)) as Shared
        const age = now - seen.at
        if (seen.by !== id && age >= 0 && age < SHARED_FRESH_MS) return seen
      } catch {
        // No scan yet, or one cut short: this session looks.
      }
      const mine = await look(now)
      await $.fs.write(shared, JSON.stringify(mine))
      return mine
    }

    const readSessions = async (now: number) => {
      const sessions: { title: string; cwd: string }[] = []
      for (const f of await $.fs.list(dir).catch(() => [])) {
        if (!f.name.endsWith('.json') || now - f.mtimeMs > FRESH_MS) continue
        try {
          sessions.push(JSON.parse(await $.fs.read(`${dir}/${f.name}`)))
        } catch {
          // A session file that cannot be read or parsed is skipped.
        }
      }
      return sessions.sort((a, b) => b.cwd.length - a.cwd.length)
    }

    let shownSys = ''
    let shownServers = ''
    const scan = async () => {
      if (busy) return
      busy = true
      try {
        const now = await $.clock.now()
        await heartbeat(now)
        const seen = await lookOrRead(now)

        // A write draws the band again, so write only what reads differently there.
        const sysKey = `${Math.round(seen.sys.cpu)} ${seen.sys.ramUsed.toFixed(1)} ${seen.sys.gpu}`
        if (sysKey !== shownSys) {
          await update($, sys, () => seen.sys)
          shownSys = sysKey
        }

        if (seen.at < changedAt) return
        const sessions = seen.servers.length === 0 ? [] : await readSessions(now)
        const list = seen.servers.map(one => ({
          ...one,
          cwd: tilde(one.cwd, home),
          session: sessions.find(s => one.cwd === s.cwd || one.cwd.startsWith(`${s.cwd}/`))?.title,
        }))
        const listKey = `${changedAt} ${JSON.stringify(list)}`
        if (listKey !== shownServers) {
          await update($, servers, () => list)
          shownServers = listKey
        }
      } catch {
        // A failed poll keeps the last list; the next tick tries again.
      } finally {
        busy = false
      }
    }

    await update($, isExpanded, () => true)
    void scan()
    $.clock.every(POLL_MS, () => void scan())

    return next(e)
  })

  on('command.run', { command: 'localhost-servers' }, async $ => {
    const was = await read($, isExpanded)
    await update($, isExpanded, () => !was)

    return { text: was ? 'Localhost servers band collapsed.' : 'Localhost servers band expanded.' }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) {
      return next(e)
    }

    const ui = $.ui.resolve(e)
    const { Box, Button, Text } = ui
    const hasSvg = ui.Svg !== undefined
    const cell = (c: (typeof COLS)[number], child: unknown) => (
      <Box
        key={c.name}
        width={c.width}
        flexGrow={c.width === undefined ? 1 : 0}
        flexShrink={c.width === undefined ? 1 : 0}
        overflow="hidden"
      >
        {child}
      </Box>
    )
    const [list, open, load] = [await read($, servers), await read($, isExpanded), await read($, sys)]
    const summary = list.length === 0 ? 'no servers listening' : `${list.length} listening`
    const stats = `CPU ${Math.round(load.cpu)}% · RAM ${load.ramUsed.toFixed(1)}/${load.ramTotal.toFixed(0)} GB · GPU ${
      load.gpu === null ? 'n/a' : `${load.gpu}%`
    }`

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

    if (!open) {
      return (
        <Box gap={2} paddingY={0.8}>
          {toggle}
          <Text bold>SERVERS</Text>
          <Text dimColor>{summary}</Text>
          <Text dimColor>{stats}</Text>
          <Text color="#7dff9a">{list.map(s => `:${s.port}`).join(' ')}</Text>
        </Box>
      )
    }

    const sessions = [...new Set(list.map(s => s.session ?? ''))].sort()

    return (
      <Box flexDirection="column" gap={1} paddingX={0.5}>
        <Box gap={2} paddingY={0.8}>
          {toggle}
          <Text bold>SERVERS</Text>
          <Text dimColor>{summary}</Text>
          <Text dimColor>{stats}</Text>
        </Box>
        <Box flexDirection="column" gap={4}>
          {sessions.map(id => {
            const group = list.filter(s => (s.session ?? '') === id)
            return (
              <Box key={id} flexDirection="column">
                <Box paddingBottom={2}>
                  <Text bold color="#5fe3ff">
                    {`Session | ${id === '' ? 'none' : id} | ${shortPath(group[0]?.cwd ?? '')}`}
                  </Text>
                </Box>
                <Box paddingBottom={1}>
                  {COLS.map(c =>
                    cell(
                      c,
                      <Text dimColor bold>
                        {c.name}
                      </Text>,
                    ),
                  )}
                  <Box width={ACTION_WIDTH} flexShrink={0}>
                    <Text dimColor bold>
                      ACTION
                    </Text>
                  </Box>
                </Box>
                <Box flexDirection="column" gap={1}>
                  {group.map(s => (
                    <Box key={`${s.pid}:${s.port}`} alignItems="center" hover={{ backgroundColor: '#2b3140' }}>
                      {cell(
                        COLS[0]!,
                        <Text bold color={s.scope === 'local' ? '#7dff9a' : '#ffe066'}>{`:${s.port}`}</Text>,
                      )}
                      {cell(COLS[1]!, <Text wrap="truncate">{label(s.cmd)}</Text>)}
                      {cell(COLS[2]!, <Text>{String(s.pid)}</Text>)}
                      {cell(COLS[3]!, <Text>{s.up}</Text>)}
                      {cell(COLS[4]!, <Text>{`${s.cpu.toFixed(1)}%`}</Text>)}
                      {cell(
                        COLS[5]!,
                        <Text>{s.mem >= 1024 ? `${(s.mem / 1024).toFixed(1)} GB` : `${Math.round(s.mem)} MB`}</Text>,
                      )}
                      <Box width={ACTION_WIDTH} flexShrink={0} gap={1}>
                        <Button key={`stop:${s.pid}`} label="STOP" onPress={() => signal($, s, 'TERM')} />
                        <Button key={`kill:${s.pid}`} label="TERMINATE" onPress={() => signal($, s, 'KILL')} />
                      </Box>
                    </Box>
                  ))}
                </Box>
              </Box>
            )
          })}
        </Box>
      </Box>
    )
  })
}
