import { setProvider as setChat } from '@molecule/api-ai'
import { setProvider as setImage } from '@molecule/api-ai-image-generation'
import { enhancePrompt, runImageGeneration } from '@molecule/api-ai-image-generation-pipeline'
const base = { prompt: 'Mountain lake' }
const offline = [await runImageGeneration(base), await enhancePrompt(base)]
let request, response
setImage({
  generate: async (params) => {
    request = params
    if (response.error) throw new Error(response.error)
    return response
  },
})
const images = []
for (const [model, provider, reply] of [
  [undefined, undefined, { images: [] }],
  ['custom', 'openai', { images: [{ url: 'https://example.test/1', revisedPrompt: 'revised' }] }],
  ['reverie-print', 'openai', { images: [{ base64: 'YWJj' }] }],
  ['other', 'local', { error: 'unavailable' }],
  ['gpt-image-1', 'local', { images: [{}, { url: 'ignore' }] }],
  ['dall-e-2', 'openai', { images: [{ url: 'https://example.test/2' }] }],
]) {
  const options = {
    ...base,
    model,
    provider,
    ...(model ? { stylePromptModifier: '  watercolour ', style: 'custom', size: '512x512' } : {}),
  }
  response = reply
  const result = await runImageGeneration(options)
  images.push({ options, result, reply, request })
}
setChat('fixture', {
  async *chat(params) {
    request = params
    yield* response
  },
})
const prompts = []
for (const events of [
  [
    { type: 'text', text: ' A' },
    { type: 'text', content: ' B ' },
  ],
  [{ type: 'text', content: 'partial' }, { type: 'error' }],
  [],
  [{ type: 'text', content: ' ' }],
]) {
  const options = events.length
    ? base
    : { ...base, providerName: 'fixture', maxTokens: 123, temperature: 0, system: 'system' }
  response = events
  const result = await enhancePrompt(options)
  prompts.push({ options, result, events, request })
}
console.log(JSON.stringify({ base, offline, images, prompts }))
