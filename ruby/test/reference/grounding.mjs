import { setProvider } from '@molecule/api-ai'
import { createProvider } from '@molecule/api-ocr-llm'
import { provider as rag } from '@molecule/api-ai-rag-llm'
import * as ai from '@molecule/api-ai-embeddings'
import * as vectors from '@molecule/api-ai-vector-store'
import { provider } from '@molecule/api-ai-vector-store-memory'

const calls = []
let reply
const adapter = {
  async *chat(request) {
    calls.push(request)
    if (reply === null) {
      yield { type: 'error', errorKey: 'ai.noQuota', message: 'private' }
      return
    }
    yield { type: 'text', content: reply.slice(0, 3) }
    yield { type: 'thinking', content: 'ignored' }
    yield { type: 'text', content: reply.slice(3) }
    yield { type: 'usage', usage: { inputTokens: 9, outputTokens: 4 } }
  },
}
setProvider('fixture', adapter)
setProvider(adapter)
const vector = (t) => (t === 'red' ? [1, 0] : [0, 1])
ai.setProvider({
  embedDocuments: async (texts) => texts.map(vector),
  embedQuery: async (text) => vector(text),
  embed: async ({ input }) => ({ embeddings: [input].flat().map(vector) }),
})
vectors.setProvider(provider)
async function run(scenario, execute) {
  calls.length = 0
  reply = scenario.reply
  let outcome
  try {
    outcome = (await execute()) ?? null
  } catch (e) {
    outcome = { error: e.message, errorKey: e.errorKey }
  }
  return { scenario, outcome, calls: [...calls] }
}
const ocr = []
for (const [size, config, options, answer] of [
  [3, {}, {}, '  first\nsecond  '],
  [
    2051,
    { model: 'fixture', temperature: 0, instructions: 'Read columns', language: 'de' },
    { language: 'fr' },
    '```text\nprose\n```',
  ],
  [65001, { language: 'es' }, {}, ''],
  [17, { maxOutputTokens: 370 }, {}, '```\nx\n``` more'],
  [2, {}, {}, null],
]) {
  const data = Buffer.alloc(size + 4, 255).subarray(2, size + 2)
  data[0] = 0
  ocr.push(
    await run({ size, config, options, reply: answer }, () =>
      createProvider({ ...config, ai: adapter }).recognize(
        { data, mimeType: 'image/png' },
        options,
      ),
    ),
  )
}
const retrieval = []
const documents = [
  { id: 'one', text: 'red', metadata: { color: 'red' } },
  { id: 'two', text: 'blue' },
]
for (const [method, options, answer = 'valid [1]'] of [
  ['ingest', { documents: [] }],
  ['ingest', { documents, model: 'embedding' }],
  ['query', { query: 'red', system: 'Be brief', provider: 'fixture', model: 'test' }],
  ['query', { query: 'blue', topK: 1 }],
  ['query', { query: 'red', filter: [{ field: 'color', operator: 'eq', value: 'red' }] }],
  ['query', { query: 'red', provider: 'missing' }],
  ['query', { query: 'blue' }, null],
  ['remove', { ids: ['one'] }],
  ['query', { query: 'red', minScore: 0.9 }],
  ['remove', { ids: ['two'] }],
]) {
  const input = { collection: 'docs', ...options }
  retrieval.push(await run({ method, input, reply: answer }, () => rag[method](input)))
}
console.log(JSON.stringify({ ocr, retrieval }))
