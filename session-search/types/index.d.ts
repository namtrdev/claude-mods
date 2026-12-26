export type Mode = 'messages' | 'titles' | 'both'
export type Filter = 'all' | 'active' | 'archived'

export type Row = {
  id: string // the desktop app's id, which its links take
  cli: string // Claude Code's id, the transcript's name
  title: string
  isArchived: boolean
  snippet: string // the newest matching message around the match; empty when only the title matched
}

export type Found = { query: string; rows: Row[]; total: number }

declare module 'claude-code' {
  interface PluginState {
    'session-search': { query: string; mode: Mode; filter: Filter; found: Found | null; problem: string }
  }
}
