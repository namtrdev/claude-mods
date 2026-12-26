import { expect, test } from 'claude-code/testing'

// What was found in a text is kept, so the same text must read the same however often, and whatever came between.
const EMAIL = ['jane.roe', 'example.com'].join('@')
const mask = async ($: any, text: string) => String((await $.prompt.submit({ text })).text ?? '')
const t = (name: string, body: (m: (text: string) => Promise<string>, $: any) => Promise<void>) =>
  test(name, async ($, on) => {
    on('prompt.submit', (_, e) => ({ text: e.text }))
    on('ui.toast', () => ({ value: undefined }))
    await body(text => mask($, text), $)
  })

t('the same text is masked the same each time', async m => {
  const text = `write to ${EMAIL} today`
  for (let i = 0; i < 3; i++) expect(await m(text)).toBe('write to [hidden:email] today')
})

t('texts that differ by one character are told apart', async m => {
  expect(await m(`to ${EMAIL}`)).toBe('to [hidden:email]')
  expect(await m(`to ${EMAIL.replace('@', ' ')}`)).toBe(`to ${EMAIL.replace('@', ' ')}`)
})

t('a text pushed out by many others is found again', async m => {
  const text = `write to ${EMAIL} today`
  await m(text)
  for (let i = 0; i < 520; i++) await m(`plain ${i}`)
  expect(await m(text)).toBe('write to [hidden:email] today')
})

t('a reply drawn twice hides the same item twice', async (_, $) => {
  for (let i = 0; i < 2; i++) {
    const ui = await $.ui.mount({
      plugin: 'hide-sensitive',
      component: 'AssistantMessage',
      requestId: `m${i}`,
      surface: 'desktop',
      props: { text: `mail ${EMAIL}`, isFirstOfReply: true },
    })
    const shown = (await ui.find({ type: 'Markdown' }))?.text ?? ''
    expect(shown).toContain('████ email')
    expect(shown).not.toContain(EMAIL)
    await ui.unmount()
  }
})
