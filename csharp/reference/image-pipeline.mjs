import { setProvider as setChat } from '@molecule/api-ai'
import { setProvider } from '@molecule/api-ai-image-generation'
import * as p from '@molecule/api-ai-image-generation-pipeline'
const values = [],
  requests = [],
  chats = []
for (const modifier of [null, '', '  ', ' bold '])
  values.push(p.applyStyleToPrompt('test', modifier))
for (const brand of [null, 'reverie-print', 'dall-e-2', 'gpt-image-1', 'other'])
  for (const provider of ['openai', 'other']) values.push(p.defaultResolveModel(brand, provider))
const options = { prompt: 'test' }
values.push(await p.runImageGeneration(options), await p.enhancePrompt(options))
for (const reply of [
  [],
  [{ url: 'https://example.invalid/', revisedPrompt: 'new' }],
  [{ base64: 'YQ==' }],
  null,
]) {
  setProvider({
    generate: async (params) => {
      requests.push({ ...params, model: params.model ?? null })
      if (!reply) throw new Error('test')
      return { images: reply }
    },
  })
  values.push(
    await p.runImageGeneration({
      ...options,
      model: 'reverie-print',
      stylePromptModifier: ' vivid ',
    }),
    await p.runImageGeneration({ ...options, resolveModel: () => 'custom' }),
  )
}
for (const events of [
  [],
  [
    { type: 'text', content: ' hi' },
    { type: 'text', text: ' there ' },
  ],
  [{ type: 'text', content: 'part' }, { type: 'error' }],
  null,
]) {
  const provider = {
    async *chat(request) {
      chats.push(request)
      if (!events) throw new Error('test')
      yield* events
    },
  }
  setChat(provider)
  setChat('named', provider)
  values.push(
    await p.enhancePrompt(options),
    await p.enhancePrompt({
      ...options,
      providerName: 'named',
      system: 'rewrite',
      maxTokens: 20,
      temperature: 0.1,
    }),
  )
}
console.log(JSON.stringify({ values, requests, chats }))
