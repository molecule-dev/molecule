import { setProvider } from '@molecule/api-ai'
import { provider as classifier } from '@molecule/api-ai-classification-llm'
import { createProvider } from '@molecule/api-ai-translation-llm'
let calls, replies
const chat = {
  async *chat(p) {
    calls.push(p)
    const value = replies.shift()
    if (value === 'error') {
      yield { type: 'error', errorKey: 'ai.error.apiError', message: 'declined' }
      return
    }
    yield { type: 'text', content: value }
    yield { type: 'done', usage: { inputTokens: 9, outputTokens: 4 } }
  },
}
setProvider('local', chat)
setProvider(chat)
const result = { labels: [], texts: [] }
for (const [i, raw] of [
  '{"scores":{"a":1.3,"b":"0.4","c":-3}}',
  'prefix {"scores":{"c":".8","b":0.8,"unexpected":"} {"}} trailing {}',
  '{"scores":{"a":true,"c":null}}',
  '{"scores":[]}',
  'bad',
  'error',
  '',
  '',
].entries()) {
  const input = {
    text: 'Sample',
    labels: i === 7 ? [] : ['a', 'b', 'c'],
    provider: i === 6 ? 'missing' : 'local',
    ...(i % 2 ? { multiLabel: true, instructions: 'Examples', model: 'fixture' } : {}),
  }
  calls = []
  replies = [raw]
  let response
  try {
    response = await classifier.classify(input)
  } catch (e) {
    response = { error: e.message }
  }
  result.labels.push({ input, raw, calls, response })
}
const provider = createProvider({
  instructions: 'Plain language.',
  temperature: 0,
  model: 'fixture',
  batchSize: 3,
})
result.languages = await provider.getSupportedLanguages()
for (const [opts, data] of [
  [{ text: [] }, []],
  [{ text: 'Hello 🌱' }, ['{"translations":["Bonjour 🌱"]}']],
  [
    {
      text: ['A $x', 'old $xx', 'new $xx $x', 'last'],
      sourceLang: 'en',
      context: 'buttons',
      protect: ['$x', '$xx', '$x'],
    },
    [
      '{"translations":["A ⟦0⟧","bad","bad ⟦1⟧ ⟦1⟧"]}',
      '{"translations":["B ⟦0⟧"]}',
      '{"translations":["C ⟦1⟧ ⟦0⟧"]}',
      '{"translations":["fin"]}',
    ],
  ],
  [
    { text: ['zero', 'one'] },
    ['{}', 'bad', '{"translations":["zéro"]}', '{"translations":["un"]}'],
  ],
  [{ text: 'hi $x', protect: ['$x'] }, ['bad', 'bad']],
  [{ text: 'a'.repeat(320) }, ['prefix {"translations":["A"]} suffix']],
  [{ text: 'test' }, ['error']],
]) {
  calls = []
  replies = [...data]
  const input = { ...opts, targetLang: 'fr' }
  let response
  try {
    response = await provider.translate(input)
  } catch (e) {
    response = { error: e.message, errorKey: e.errorKey }
  }
  result.texts.push({
    input,
    data,
    calls,
    response,
    count: (await provider.getUsage()).characterCount,
  })
}
console.log(JSON.stringify(result))
