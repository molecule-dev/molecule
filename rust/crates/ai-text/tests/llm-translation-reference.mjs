import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const { createProvider } = await import(pathToFileURL(process.argv[2]))
const requests = []
const ai = {
  name: 'rust-translator-fixture',
  async *chat(params) {
    const { strings } = JSON.parse(params.messages[0].content)
    assert.ok(strings.every((text) => !text.includes('rust-opaque-token')))
    requests.push({
      system: params.system,
      model: params.model,
      temperature: params.temperature ?? null,
      maxTokens: params.maxTokens,
      strings,
    })
    let content
    if (strings.length !== 1) {
      content = JSON.stringify({ translations: [42] })
    } else if (strings[0].startsWith('Rust drop')) {
      content = JSON.stringify({ translations: ['Eemaldatud'] })
    } else {
      content = `Translated:\n\u0060\u0060\u0060json\n${JSON.stringify({ translations: [`Eesti ${strings[0]}`] })}\n\u0060\u0060\u0060`
    }
    yield { type: 'text', content }
  },
}
const provider = createProvider({
  ai,
  model: 'rust-localizer',
  instructions: 'Rust standing instructions',
  temperature: 0,
})
assert.equal(provider.name, 'llm')
const request = {
  text: ['Rust keep rust-opaque-token and rust-opaque-token', 'Rust drop rust-opaque-token'],
  targetLang: 'ET',
  sourceLang: 'en',
  protect: ['rust-opaque-token'],
  context: 'Rust fixture interface labels',
}
const empty = await provider.translate({ text: [], targetLang: 'ET' })
const translations = await provider.translate(request)
const usage = await provider.getUsage()
const languages = await provider.getSupportedLanguages('target')
process.stdout.write(JSON.stringify({ requests, empty, translations, usage, languages }))
