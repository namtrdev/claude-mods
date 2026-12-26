/** A file as it stood before the turn changed it: its text is the `originals` member named `id`. */
export type Snap = { path: string; id: string; size: number; isNew: boolean }
export type Turn = { no: number; at: number; prompt: string; snaps: Snap[] }

declare module 'claude-code' {
  interface PluginState {
    'turn-checkpoint': { turns: Shaped<Turn[]>; originals: StateFamily<string> }
  }
}
