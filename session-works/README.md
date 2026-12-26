# Claude Works

A pane that lists your Claude Code sessions, the most recent first. Each row shows a session's status, id and title, with two actions. Click a row to open that session in the Claude desktop app.

The plugin is named `session-works`, because Claude Code reserves names that start with `claude-`.

## Install

```
/plugin marketplace add namtrdev/claude-mods
/plugin install session-works@namtrdev-mods
```

## Use

Command: /claude-works (open the pane).

- Show: Active (the default), Archived or All sessions.
- Archive: the app archives the session, which stops it and cleans up its worktree; files Git ignores in that worktree can be lost. The app may ask you first, and refuses for a session that is pinned, still working or open on screen; the pane then shows its reason. On an archived session the action is Restore. While the app works it reads "...".
- Done: a mark of this mod's own, kept across sessions. It changes nothing in the app, and a done session still counts as active. Undo takes the mark off.

The desktop app draws the two actions as links, other surfaces as buttons.

An archived or done session is struck through and faded.

The mod reads the desktop app's session records in `~/Library/Application Support/Claude/claude-code-sessions`, so it works on macOS and lists only sessions the desktop app knows. It shows the sessions of the account and organization this session belongs to; run from a terminal, it lists those of every account and cannot archive, since that is the app's to do. It needs a Claude Code whose buttons can hold a table row: 2.1.358 draws it, 2.1.310 does not. Nothing leaves your machine.

## License

MIT, Copyright (c) 2026 Jackie.
