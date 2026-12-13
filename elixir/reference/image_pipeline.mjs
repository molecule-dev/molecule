import { setProvider as setAI } from '@molecule/api-ai'
import { setProvider as setImage } from '@molecule/api-ai-image-generation'
import { runImageGeneration, enhancePrompt } from '@molecule/api-ai-image-generation-pipeline'
const prompt = 'Landscape'
const results = {
  queued: await runImageGeneration({ prompt }),
  plain: await enhancePrompt({ prompt }),
  images: [],
  chats: [],
}
let current
setImage({
  async generate(p) {
    current.params = p
    if (current.fail) throw new Error('test failure')
    return { images: current.images }
  },
})
for (const model of [undefined, 'reverie-print', 'custom', 'gpt-image-1.5', 'dall-e-3']) {
  for (const [i, images] of [
    [],
    [{ base64: 'AQID', revisedPrompt: 'Revised' }],
    [{ url: 'https://example.test/1', base64: 'AQID' }, { url: 'unused' }],
    null,
  ].entries()) {
    const input = {
      prompt,
      model,
      ...(i === 2
        ? {
            provider: 'custom',
            style: 'bright',
            size: '512x512',
            stylePromptModifier: '  warm light  ',
          }
        : {}),
    }
    current = { input, images, fail: images === null }
    current.result = await runImageGeneration(input)
    results.images.push(current)
  }
}
const chat = (name) => ({
  async *chat(p) {
    current.name = name
    current.params = p
    yield { type: 'thinking', content: 'skip' }
    if (current.mode === 'throw') throw new Error('offline')
    yield { type: 'text', content: current.mode === 'empty' ? '   ' : '  Green' }
    if (current.mode === 'error') yield { type: 'error' }
    if (current.mode === 'ok') yield { type: 'text', text: ' fields  ' }
  },
})
setAI('named', chat('named'))
setAI(chat('default'))
for (const mode of ['empty', 'ok', 'throw', 'error']) {
  for (const providerName of [undefined, 'named', 'other']) {
    const input = {
      prompt,
      providerName,
      ...(providerName ? { maxTokens: 23, temperature: 0, system: 'Style' } : {}),
    }
    current = { input, mode }
    current.result = await enhancePrompt(input)
    results.chats.push(current)
  }
}
console.log(JSON.stringify(results))
