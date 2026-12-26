# Claude Search

A pane that searches your Claude Code sessions. Each row shows a session's status, id, title and the newest message that matches, with the words you searched for marked. Click a row to open that session in the Claude desktop app.

The plugin is named `session-search`, because Claude Code reserves names that start with `claude-`.

## Install

```
/plugin marketplace add namtrdev/claude-mods
/plugin install session-search@namtrdev-mods
```

## Use

Command: /claude-search [words] (open the pane, and search for the words if given).

- Search in: Messages only, Titles only, or Both.
- Show: All, Active or Archived sessions.

The search ignores upper and lower case and looks for the words exactly as typed, spaces included. It covers what you and Claude wrote in the main conversation, not tool output, subagents or notes the app adds.

The mod reads the desktop app's session records in `~/Library/Application Support/Claude/claude-code-sessions` and the transcripts in `~/.claude/projects`, so it works on macOS and lists only sessions the desktop app knows. It shows the sessions of the account and organization this session belongs to; run from a terminal, it lists those of every account. It needs a Claude Code whose buttons can hold a table row: 2.1.358 draws it, 2.1.310 does not. Nothing is written to disk and nothing leaves your machine.

## License

MIT, Copyright (c) 2026 Jackie.
