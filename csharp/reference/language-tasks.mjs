import { setProvider as setAI } from '@molecule/api-ai'
import { provider as rag } from '@molecule/api-ai-rag-llm'
import { provider as classifier } from '@molecule/api-ai-classification-llm'
import { createProvider as decisions } from '@molecule/api-ai-decisions-llm'
import { setProvider as setVectors } from '@molecule/api-ai-vector-store'
import { provider as vectors } from '@molecule/api-ai-vector-store-memory'
import { setProvider as setEmbeddings } from '@molecule/api-ai-embeddings'
const rows = []
let row
const vector = (text) => (text.startsWith('a') ? [1, 0] : [0, 1])
setVectors(vectors)
setEmbeddings({
  embedQuery: vector,
  embedDocuments: (docs) => docs.map(vector),
  embed: async ({ input, model }) => {
    row.calls.push({ input, model })
    return { embeddings: [input].flat().map(vector) }
  },
})
function chat(name) {
  return {
    name,
    async *chat(options) {
      row.calls.push({ name, options })
      yield* row.events
    },
  }
}
setAI(chat('default'))
setAI('named', chat('named'))
setAI(chat('default'))
async function test(op, input, text, config = {}, end = 'done') {
  const usage = { inputTokens: 9, outputTokens: 24, totalTokens: 33 }
  const events =
    text === null
      ? [{ type: 'error', message: 'generation failed', errorKey: 'ai.error' }]
      : [
          { type: 'text', content: text.slice(0, 3) },
          { type: 'text', content: text.slice(3) },
          { type: end, usage },
        ]
  row = { op, input, config, events, calls: [], outcome: {} }
  try {
    const provider = op === 'classify' ? classifier : op === 'decide' ? decisions(config) : rag
    row.outcome.value = await provider[op](input)
  } catch (e) {
    row.outcome = { error: e.message, errorKey: e.errorKey }
  }
  rows.push(row)
}
const collection = 'docs'
await test('ingest', { collection, documents: [] }, '')
await test(
  'ingest',
  {
    collection,
    documents: [
      { id: 'a', text: 'alpha', metadata: { tag: 'one' } },
      { id: 'b', text: 'beta', metadata: { tag: 'two' } },
    ],
    model: 'custom',
  },
  '',
)
for (const part of [
  {},
  { minScore: 0.2 },
  { minScore: 1.5 },
  { provider: 'named', topK: 1, model: 'other', system: 'Be brief' },
  { provider: 'missing' },
  { filter: [{ field: 'tag', operator: 'eq', value: 'two' }] },
])
  await test('query', { collection, query: 'a', ...part }, 'response [1]')
await test('query', { collection, query: 'a' }, null)
await test('remove', { collection, ids: ['a'] }, '')
await test('query', { collection, query: 'a' }, 'response', {}, 'usage')
await test('remove', { collection, ids: ['b'] }, '')
await test('query', { collection, query: 'a' }, 'empty', {}, 'other')
const input = { labels: ['a', 'b', 'c'], text: 'test' }
for (const labels of [null, [], ['a'], ['a', 'b', 'a', 'c'], ['constructor', '__proto__', 'other']])
  await test(
    'classify',
    { ...input, labels },
    '{"scores":{"a":1,"constructor":0.5,"__proto__":0.3}}',
  )
for (const part of [
  {},
  { multiLabel: true, instructions: 'be strict', provider: 'named', model: 'custom' },
  { provider: 'missing' },
])
  await test('classify', { ...input, ...part }, '{"scores":{"a":0.4,"b":0.8,"c":0.4}}')
for (const text of [
  '',
  'prefix',
  '{',
  '{bad}',
  '{}',
  '{"scores":[]}',
  '{"scores":null}',
  '{"scores":{"b":"0.7","c":3,"a":-1}}',
  '{"scores":{"a":"bad","b":[1],"c":false}}',
  'here ```JSON\n{"scores":{"b":true},"nested":{"t":"}"}}\n``` end',
  null,
])
  await test('classify', input, text)
const state = { user: 'example', category: 'test' }
const questions = {
  kind: { type: 'choice', instructions: 'choose', criteria: { a: 'First', b: 'Second' } },
  rating: { type: 'score', instructions: 'rate', criteria: ['low', 'middle', 'high'] },
  active: { type: 'yesNo', instructions: 'active', criteria: { yes: 'ok', no: 'no' } },
}
const good =
  '{"kind":{"probabilities":{"a":0.1,"b":0.4}},"rating":{"probabilities":[1,2,-1]},"active":{"probability":0.25}}'
for (const data of [
  {},
  { state },
  { state: null, questions },
  { state, questions, minConfidence: 0.6 },
  { state: 'state', questions, images: [{ mimeType: 'image/png', data: 'AA==' }], model: 'm' },
])
  await test('decide', data, good)
for (const aiProvider of ['named', 'missing'])
  await test('decide', { state, questions }, good, {
    aiProvider,
    temperature: 0.1,
    model: 'custom',
  })
for (const text of [
  null,
  '',
  'bad'.repeat(90),
  '{broken}',
  '{}',
  '{"kind":{}}',
  '{"kind":{},"rating":{},"active":{}}',
  '{"kind":{},"rating":{},"active":{"probability":0.5}}',
  '```json\n' + good + '\n```',
])
  await test('decide', { state, questions }, text)
for (const probability of [true, '0.5', -1, 2, null, 'bad', 0.4, 0.51])
  await test(
    'decide',
    { state, questions, minConfidence: 0.75 },
    JSON.stringify({
      kind: { probabilities: { a: probability, b: 0.6 } },
      rating: { probabilities: [probability, 0, 1] },
      active: { probability },
    }),
  )
console.log(JSON.stringify(rows))
