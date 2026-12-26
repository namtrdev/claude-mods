export type Filter = 'active' | 'archived' | 'all'

export type Row = {
  id: string // the desktop app's id, which its links and tools take
  cli: string // Claude Code's id, the transcript's name
  title: string
  isArchived: boolean // the app's own mark
  isDone: boolean // this mod's mark
}

declare module 'claude-code' {
  interface PluginState {
    'session-works': { filter: Filter; rows: Row[] | null; busy: string[]; problem: string }
  }
}
