import { createProvider, extractJsonObject } from '@molecule/api-ai-decisions-llm'
const questions = {
  a: { type: 'choice', instructions: 'color', criteria: { blue: 'sky', green: 'tree' } },
  b: { type: 'score', instructions: 'quality', criteria: ['low', 'mid', 'high'] },
  c: { type: 'yesNo', instructions: 'ok?', criteria: { yes: 'valid', no: 'invalid' } },
}
const input = { state: { n: 2 }, questions, minConfidence: 0.75 }
const good = {
  a: { probabilities: { blue: '0.3', green: 0.6 } },
  b: { probabilities: [0.5, -1, 4] },
  c: { probability: 0.5 },
}
const results = []
for (const [request, text] of [
  [input, 'prefix ```json\n' + JSON.stringify(good) + '\n``` extra'],
  [
    { ...input, model: 'other', images: [{ mimeType: 'image/png', data: 'AA==' }] },
    JSON.stringify({ a: {}, b: {}, c: { probability: '0.9' } }),
  ],
  [input, 'bad'],
  [input, '{}'],
  [input, '{invalid}'],
  [input, JSON.stringify({ ...good, c: {} })],
  [input, 'error'],
  [{}, ''],
]) {
  const row = { request, text, extracted: extractJsonObject(text) }
  const aiProvider = {
    async *chat(params) {
      row.params = params
      if (text === 'error') {
        yield { type: 'error', message: 'offline' }
        return
      }
      yield { type: 'text', content: text.slice(0, 5) }
      yield { type: 'text', content: text.slice(5) }
      yield { type: 'done', usage: { inputTokens: 3, outputTokens: 4 } }
    },
  }
  try {
    row.result = await createProvider({ aiProvider, temperature: 0, model: 'test' }).decide(request)
  } catch (e) {
    row.error = e.message
  }
  results.push(row)
}
console.log(JSON.stringify(results))
