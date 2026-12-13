import { setProvider as ai } from '@molecule/api-ai'
import { setProvider as embed } from '@molecule/api-ai-embeddings'
import { setProvider as store } from '@molecule/api-ai-vector-store'
import { provider as memory } from '@molecule/api-ai-vector-store-memory'
import { provider } from '@molecule/api-ai-rag-llm'
const vector = (t) => (t === 'red' ? [1, 0] : [0, 1])
embed({
  async embedQuery(query) {
    return vector(query)
  },
  async embedDocuments(docs) {
    return docs.map(vector)
  },
})
store(memory)
const calls = []
ai('test', {
  async *chat(params) {
    calls.push(params)
    if (params.model === 'fail') {
      yield { type: 'error', errorKey: 'fixture' }
      return
    }
    yield { type: 'text', content: 'Result ' }
    yield { type: 'text', content: '[1]' }
    yield { type: 'done', usage: { inputTokens: 8, outputTokens: 4 } }
  },
})
const documents = [
  { id: 'a', text: 'red', metadata: { topic: 'color' } },
  { id: 'b', text: 'green' },
]
const cases = []
for (const [method, data] of [
  ['ingest', { documents }],
  ['query', { query: 'red' }],
  ['query', { query: 'green', topK: 1, provider: 'test', system: 'Keep short.', model: 'test' }],
  ['query', { query: 'red', minScore: 0.5 }],
  ['query', { query: 'red', provider: 'missing' }],
  ['query', { query: 'green', model: 'fail' }],
  ['remove', { ids: ['a', 'b'] }],
  ['query', { query: 'red' }],
]) {
  const input = { collection: 'ragtest', ...data }
  try {
    cases.push({ method, input, result: (await provider[method](input)) ?? null })
  } catch (e) {
    cases.push({ method, input, error: e.message, key: e.errorKey })
  }
}
console.log(JSON.stringify({ cases, calls }))
