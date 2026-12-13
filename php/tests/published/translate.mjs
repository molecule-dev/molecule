import { createProvider } from '@molecule/api-ai-translation-llm'
import { setProvider } from '@molecule/api-ai'
let queue, calls
setProvider('test', {
  async *chat(params) {
    calls.push(params)
    const answer = queue.shift()
    if (answer === null) {
      yield { type: 'error', message: 'Bad input', errorKey: 'test.input' }
      return
    }
    yield {
      type: 'text',
      content:
        typeof answer === 'string'
          ? answer
          : 'prefix ' + JSON.stringify({ translations: answer }) + ' end',
    }
  },
})
const cases = []
for (const [text, opts, config, ...answers] of [
  [[], {}, {}],
  [
    'Hello 👋',
    { sourceLang: 'en', context: 'Greeting' },
    { model: 'test', instructions: 'Short', temperature: 0 },
    ['Bonjour 👋'],
  ],
  [
    ['Hello {{name}}', 'Hello {{name}}!', 'See you'],
    { protect: ['{name}', '{{name}}', ''] },
    { batchSize: 2 },
    ['Bonjour ⟦0⟧', 'oops'],
    ['Bonjour ⟦0⟧!'],
    ['À bientôt'],
  ],
  [['a', 'b', 'c'], {}, {}, 'bad', ['A', 'B'], ['C']],
  ['One Two', { protect: ['One', 'Two'], targetLang: 'pt-BR' }, {}, ['⟦1⟧ ⟦1⟧'], ['⟦1⟧ ⟦0⟧']],
  ['Two', { protect: ['Two'] }, {}, 'bad', 'bad'],
  ['foo', {}, {}, null],
  ['😃'.repeat(160), {}, {}, ['☀️']],
]) {
  const input = { text, targetLang: 'fr', ...opts }
  calls = []
  queue = [...answers]
  const p = createProvider(config)
  const item = { input, config, answers, calls }
  try {
    item.result = await p.translate(input)
  } catch (e) {
    item.error = e.message
    item.key = e.errorKey
  }
  item.count = (await p.getUsage()).characterCount
  cases.push(item)
}
console.log(JSON.stringify({ languages: await createProvider().getSupportedLanguages(), cases }))
