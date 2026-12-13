import * as extract from '@molecule/api-ai-document-extraction'
import * as qa from '@molecule/api-ai-rag-qa'
import { provider as rag } from '@molecule/api-ai-rag-llm'
import { provider as memory } from '@molecule/api-ai-vector-store-memory'
import * as ai from '@molecule/api-ai'
import * as embeddings from '@molecule/api-ai-embeddings'
import * as vectors from '@molecule/api-ai-vector-store'
const calls = []
let reply
const chat = {
  async *chat(params) {
    calls.push(params)
    yield { type: 'thinking', content: 'skip' }
    if (reply === 'failure') {
      yield { type: 'error', errorKey: 'ai.error.apiError' }
      return
    }
    yield { type: 'text', content: reply.slice(0, 3) }
    yield { type: 'text', content: reply.slice(3) }
    yield { type: 'done', usage: { inputTokens: 13, outputTokens: 7 } }
  },
}
ai.setProvider('demo', chat)
ai.setProvider(chat)
const vec = (text) => (text.includes('two') ? [0, 1] : [1, 0])
embeddings.setProvider({
  embedQuery: async (text) => vec(text),
  embedDocuments: async (texts) => texts.map(vec),
  embed: async (p) => ({ embeddings: [p.input].flat().map(vec) }),
})
vectors.setProvider(memory)
const fields = [
  { name: 'sum', type: 'number', required: true, description: 'Amount' },
  { name: 'paid', type: 'boolean', required: true, description: 'Paid?' },
  { name: 'notes', type: 'array', description: 'Notes' },
]
const params = { fields, text: 'A receipt', model: 'fixture', context: 'billing' }
const cases = []
for (reply of [
  '{"data":{"sum":0,"paid":false}}',
  'before {"data":{"sum":null,"paid":true}} after',
  'outside ```JSON\n{"data":{}}\n``` after',
  'invalid',
  'prefix [1,2] tail',
  '{}{}',
]) {
  const result = await extract.extractFields(params)
  cases.push({
    reply,
    result,
    missing: result.data ? extract.missingRequiredFields(result, fields) : null,
    prompt: calls.pop(),
  })
}
const chunks = []
for (const text of [
  '',
  '  ',
  'one and two. Next! Tail',
  'alpha\n\nbeta and\n\ngamma\n\nend',
  'z'.repeat(112),
  'Sing! Go? Go. Stop.',
]) {
  for (const opts of [
    { maxChars: 10, overlap: 3 },
    { maxChars: 13, overlap: 1, preferParagraphs: false },
    { maxChars: 4, overlap: 9 },
    {},
  ]) {
    chunks.push({ text, opts, expected: qa.chunkText(text, opts) })
  }
}
const collection = 'articles',
  documentId = 'doc',
  text = 'one part. Next two. End.'
await memory.createCollection({ name: collection, dimension: 2, metric: 'cosine' })
const ids = await qa.indexDocument({
  collection,
  documentId,
  text,
  metadata: { tag: 'demo' },
  chunking: { maxChars: 11, overlap: 0 },
})
const query = { collection, question: 'two', model: 'fixture' }
reply = 'See [1].'
const answers = [
  await qa.answerQuestion(query),
  await qa.answerQuestion({ ...query, topK: 1, promptTemplate: '{{QUESTION}} <> {{CONTEXT}}' }),
]
await qa.deleteDocument({ collection, documentId })
answers.push(await qa.answerQuestion(query))
const prompts = calls.splice(0)
const input = { collection, query: 'two', model: 'fixture', system: 'Brief.', provider: 'demo' }
const ingested = await rag.ingest({
  collection,
  model: 'fixture',
  documents: [
    { id: 'one', text: 'one' },
    { id: 'two', text: 'two' },
  ],
})
const found = await rag.query(input)
await rag.remove({ collection, ids: ['one', 'two'] })
const empty = await rag.query(input)
const errors = []
reply = 'failure'
for (const provider of ['demo', 'missing']) {
  try {
    await rag.query({ ...input, provider })
  } catch (e) {
    errors.push([e.message, e.errorKey])
  }
}
console.log(
  JSON.stringify({
    params,
    cases,
    chunks,
    ids,
    answers,
    prompts,
    ingested,
    found,
    empty,
    errors,
    calls,
  }),
)
