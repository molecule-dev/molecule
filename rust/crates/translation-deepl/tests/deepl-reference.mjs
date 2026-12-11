import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const { createProvider, aiTranslationDeeplSecretDefinitions } = await import(
  pathToFileURL(process.argv[2])
)
const provider = createProvider({
  apiKey: 'rust-deepl-fixture:fx',
  baseUrl: process.argv[3],
  defaultFormality: 'more',
  defaultModelType: 'quality_optimized',
})
assert.equal(provider.name, 'deepl')
const empty = await provider.translate({ text: [], targetLang: 'DE' })
const text = [
  'rust < & {{rust_name}} and {{rust_name}} &lt;',
  ...Array.from({ length: 51 }, (_, index) => `rust-fixture-${index}`),
]
const batch = await provider.translate({
  text,
  targetLang: 'DE',
  sourceLang: 'EN',
  preserveFormatting: false,
  glossaryId: 'rust-glossary',
  context: 'rust-context',
  protect: ['rust_name', '{{rust_name}}', '&lt;', ''],
})
const markup = await provider.translate({
  text: '<p>{{rust_a}} &lt;</p>',
  targetLang: 'DE',
  tagHandling: 'html',
  protect: ['{{rust_a}}'],
  formality: 'default',
  modelType: 'latency_optimized',
})
const retry = await provider.translate({ text: 'rust-retry', targetLang: 'DE' })
await assert.rejects(provider.translate({ text: 'rust-quota', targetLang: 'DE' }), { status: 456 })
const target = await provider.getSupportedLanguages('target')
const source = await provider.getSupportedLanguages()
const usage = await provider.getUsage()
process.stdout.write(
  JSON.stringify({
    empty,
    batch,
    markup,
    retry,
    target,
    source,
    usage,
    secrets: aiTranslationDeeplSecretDefinitions,
  }),
)
