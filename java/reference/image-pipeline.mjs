import { setProvider as images } from '@molecule/api-ai-image-generation'
import { setProvider as ai } from '@molecule/api-ai'
import {
  runImageGeneration,
  enhancePrompt,
  applyStyleToPrompt,
  defaultResolveModel,
} from '@molecule/api-ai-image-generation-pipeline'
const prompt = 'mountain',
  out = [await runImageGeneration({ prompt }), await enhancePrompt({ prompt })],
  calls = []
for (const modifier of [null, '', '  ', ' bold ']) out.push(applyStyleToPrompt(prompt, modifier))
for (const model of [undefined, 'gpt-image-1', 'dall-e-3', 'reverie-print', 'brand'])
  for (const provider of ['openai', 'other']) out.push(defaultResolveModel(model, provider))
for (const result of [
  [{ url: 'https://example.test/asset', revisedPrompt: 'test' }],
  [{ base64: 'AQID' }],
  [],
  null,
]) {
  images({
    name: 'fixture',
    async generate(params) {
      calls.push(params)
      if (!result) throw new Error('offline')
      return { images: result }
    },
  })
  const options = { prompt, model: 'brand', stylePromptModifier: ' wide ' }
  out.push(await runImageGeneration(options))
}
for (const text of [' sharp ', '', 'error']) {
  ai({
    name: 'fixture',
    async *chat(opts) {
      calls.push(opts)
      yield text === 'error' ? { type: 'error' } : { type: 'text', content: text }
    },
  })
  out.push(await enhancePrompt({ prompt, providerName: 'missing' }))
}
console.log(JSON.stringify({ out, calls }))
