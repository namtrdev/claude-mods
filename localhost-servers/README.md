# Localhost Servers

A band above the prompt that lists the localhost servers listening now, grouped by the Claude Code session that owns them. Each row shows port, process, pid, uptime, CPU and RAM, with STOP (SIGTERM) and TERMINATE (SIGKILL) buttons.

## Install

```
/plugin marketplace add namtrdev/claude-mods
/plugin install localhost-servers@namtrdev-mods
```

## Use

Commands: /localhost-servers (expand or collapse the band).

Every few seconds the mod lists listening TCP sockets with `netstat` (or `lsof`, where `netstat` does not name the process), and reads each process's working directory with `lsof` and its uptime with `ps`. When several sessions run the mod, one of them looks and the others read what it saw from `~/.claude/localhost-servers/scan.cache`. Daemons that run from `/` are left out. Each session running this mod writes a small heartbeat file under `~/.claude/localhost-servers/` with its name and working directory; a server is shown under the session whose working directory contains the server's. Servers that match no live session appear under "none", and a session that does not run the mod cannot be matched.

The header line also shows CPU, RAM and GPU load for the whole machine (GPU is read every 30 seconds, and is per machine only: macOS gives no per-process GPU figure without sudo).

STOP and TERMINATE first check that the pid still runs the command that was listed, then send the signal. Nothing leaves your machine.

## License

MIT, Copyright (c) 2026 Jackie.

Icons: Lucide (ISC). See THIRD_PARTY_NOTICES.md.
