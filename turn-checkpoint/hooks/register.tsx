import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Turn } from '../types'

// The list holds no file text: each original is a value of its own, so saving one writes that file alone and not every
// original kept so far. The shape tag sets aside the lists of versions that kept the text inside.
const turns = atom({ plugin: 'turn-checkpoint', key: 'turns' } as const, [], { shape: 'originals-apart' })
const originals = { plugin: 'turn-checkpoint', key: 'originals' } as const

const WRITERS = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/

const size = (list: Turn[]) => list.reduce((sum, t) => sum + t.snaps.reduce((s, one) => s + one.size, 0), 0)

type Host = Pick<EngineInterface, 'state'>

// Applies `change` to the list and empties the originals of the turns it dropped (a value cannot be deleted).
const keep = async ($: Host, change: (list: Turn[]) => Turn[]) => {
  let gone: Turn[] = []
  await update($, turns, list => {
    const kept = change(list)
    gone = list.filter(t => !kept.some(one => one.no === t.no))
    return kept
  })
  for (const snap of gone.flatMap(t => t.snaps)) {
    if (snap.size > 0) await $.state.set({ ...originals, id: snap.id }, '')
  }
}

// Saves under way, by id: a second edit of the same file waits for the first one's save and makes none of its own.
const saving = new Map<string, Promise<void>>()

export const register: Register = (on, options) => {
  const maxTurns = Math.max(1, Number(options.maxTurns ?? 20))
  const maxBytes = Math.max(0.1, Number(options.maxMegabytes ?? 2)) * 1_000_000
  let counter = 0

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'undo-turn', description: 'Restore the files the last turn changed' })
    await $.command.register({ name: 'checkpoints', description: 'List the turns that changed files' })

    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command === undefined) {
      const at = await $.clock.now()
      // The list outlives a hot reload and the counter does not: go on from whichever is ahead.
      const list = await read($, turns)
      counter = Math.max(counter, list[list.length - 1]?.no ?? 0) + 1
      const no = counter
      await keep($, all => [...all, { no, at, prompt: e.text.slice(0, 60), snaps: [] }].slice(-maxTurns))
    }

    return next(e)
  })

  on('tool.call', { tool: WRITERS }, async ($, e, next) => {
    const input = e as unknown as Record<string, unknown>
    const path = String(input.file_path ?? input.notebook_path ?? '')
    const list = await read($, turns)
    const current = list[list.length - 1]
    if (path !== '' && current !== undefined && !current.snaps.some(one => one.path === path)) {
      const id = `${current.no}:${path}`
      const save = async () => {
        let original: string | undefined
        try {
          original = await $.fs.read(path)
        } catch {
          // The file does not exist yet: the turn creates it.
        }
        if (original !== undefined) await $.state.set({ ...originals, id }, original)
        const snap = { path, id, size: original?.length ?? 0, isNew: original === undefined }
        await keep($, all => {
          let kept = all.map(t => (t.no === current.no ? { ...t, snaps: [...t.snaps, snap] } : t))
          while (kept.length > 1 && size(kept) > maxBytes) kept = kept.slice(1)
          return kept
        })
      }
      const running = saving.get(id) ?? save().finally(() => saving.delete(id))
      saving.set(id, running)
      await running
    }

    return next(e)
  })

  on('command.run', { command: 'checkpoints' }, async $ => {
    const list = (await read($, turns)).filter(t => t.snaps.length > 0)
    if (list.length === 0) {
      return { text: 'No turn has changed a file yet.' }
    }

    return {
      text: list.map(t => `#${t.no} "${t.prompt}": ${t.snaps.map(s => s.path.split('/').pop()).join(', ')}`).join('\n'),
    }
  })

  on('command.run', { command: 'undo-turn' }, async $ => {
    const list = await read($, turns)
    const target = [...list].reverse().find(t => t.snaps.length > 0)
    if (target === undefined) {
      return { text: 'Nothing to undo: no turn has changed a file.' }
    }
    const restored: string[] = []
    const created: string[] = []
    for (const snap of target.snaps) {
      if (snap.isNew) {
        created.push(snap.path)
      } else {
        const { value } = await $.state.get({ ...originals, id: snap.id })
        await $.fs.write(snap.path, value ?? '')
        restored.push(snap.path)
      }
    }
    await keep($, all => all.filter(t => t.no !== target.no))

    return {
      text: [
        `Undid turn #${target.no} ("${target.prompt}").`,
        `Restored ${restored.length}: ${restored.join(', ') || 'none'}`,
        created.length > 0
          ? `Created by that turn and left in place (delete them yourself): ${created.join(', ')}`
          : '',
      ]
        .filter(Boolean)
        .join('\n'),
    }
  })
}
