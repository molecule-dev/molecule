import * as pkg from '@molecule/api-ai-translation-llm'
const rows = []
const inputs = [
  'The {{value}} is x+y.',
  'A {{value}} {{value}}',
  'No tokens',
  '🎉 € $1',
  'replace $$ and a.b',
  'hello!',
  '{{value}}'.repeat(112),
]
const protect = ['', 'x+y', '{{value}}', '{{', '$$', 'a.b', '$1', '{{value}}']
for (let i = 0; i < 160; i++) {
  const calls = []
  const ai = {
    name: 'fixture',
    async *chat(params) {
      const n = calls.length
      const texts = JSON.parse(params.messages[0].content).strings
      let translations = texts.map(
        (s, k) => 'OK ' + ((i + k + n) % 4 ? s : s.replaceAll(/⟦\d+⟧/g, '')),
      )
      const answer =
        (i + n) % 8 === 1 || i % 13 === 0 ? 'invalid' : JSON.stringify({ translations })
      calls.push({ params, answer })
      if (i % 23 === 1) {
        yield { type: 'error', message: 'fixture' }
        return
      }
      yield { type: 'text', content: answer }
    },
  }
  const config = {
    model: i % 2 ? 'demo' : undefined,
    instructions: i % 3 ? 'Keep tone' : undefined,
    temperature: i % 4 ? 0.25 : undefined,
    batchSize: i % 5,
  }
  const provider = pkg.createProvider({ ...config, ai })
  const input = {
    text: i % 2 ? inputs.slice(0, i % 8) : inputs[i % inputs.length],
    protect,
    targetLang: ['de', 'zh-TW', 'pt-BR', 'ja', 'fr'][i % 5],
    sourceLang: i % 4 ? 'en' : undefined,
    context: i % 2 ? 'test' : undefined,
  }
  const row = { i, input, config, calls }
  try {
    row.value = await provider.translate(input)
  } catch (e) {
    row.error = e.message
  }
  row.usage = (await provider.getUsage()).characterCount
  rows.push(row)
}
const masks = inputs.map((text) => {
  const mask = pkg.maskText(text, protect)
  return {
    text,
    mask,
    cases: [
      mask.masked,
      mask.masked + '⟦8⟧',
      mask.masked.replace('⟦0⟧', '⟦1⟧'),
      '⟦1⟧⟦0⟧',
      '⟦9999999999999999⟧',
    ].map((s) => [s, pkg.tokensIntact(s, mask.originals), pkg.unmaskText(s, mask.originals)]),
  }
})
process.stdout.write(
  JSON.stringify({ languages: await pkg.provider.getSupportedLanguages(), rows, masks, protect }),
)
