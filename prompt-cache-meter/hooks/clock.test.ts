import { expect, mock, test } from 'claude-code/testing'

const BAND = { plugin: 'prompt-cache-meter', component: 'AbovePrompt', requestId: 'band', surface: 'desktop' } as const
const USAGE = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 90, cache_creation_input_tokens: 0 }

const world = async ($: any, on: any) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const shown: (string | undefined)[] = []
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.status', (_: any, e: any) => {
    shown.push(e.text)
    return { value: undefined }
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const turn = () => $.turn.complete({ answer: '', usage: USAGE })
  return { clock, shown, turn }
}

test('nothing ticks before the first turn', async ($: any, on: any) => {
  const { clock, shown } = await world($, on)
  await clock.advance(10_000)
  expect(shown).toEqual([])
})

test('counts down while warm, says cold once, then stops', async ($: any, on: any) => {
  const { clock, shown, turn } = await world($, on)
  await turn()
  await clock.advance(1000)
  expect(shown).toEqual(['cache warm 4:59'])
  await clock.advance(299_000)
  expect(shown.at(-1)).toBe('cache cold')
  const ticks = shown.length
  await clock.advance(60_000)
  expect(shown.length).toBe(ticks)
})

test('the next turn starts the countdown again', async ($: any, on: any) => {
  const { clock, shown, turn } = await world($, on)
  await turn()
  await clock.advance(310_000)
  await turn()
  await clock.advance(1000)
  expect(shown.at(-1)).toBe('cache warm 4:59')
})

test('two turns in a row keep one clock', async ($: any, on: any) => {
  const { clock, shown, turn } = await world($, on)
  await turn()
  await turn()
  await clock.advance(3000)
  expect(shown.length).toBe(3)
})

test('a longer lifetime warms a cold clock', async ($: any, on: any) => {
  const { clock, shown, turn } = await world($, on)
  await turn()
  await clock.advance(310_000)
  const ui = await $.ui.mount({ ...BAND, props: { hasSurvey: false } })
  await ui.press({ key: 'ttl-1h' })
  await clock.advance(1000)
  expect(shown.at(-1)).toBe('cache warm 54:49')
  await ui.unmount()
})
