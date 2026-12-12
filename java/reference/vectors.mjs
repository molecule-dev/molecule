import { provider } from '@molecule/api-ai-vector-store-memory'
import { setProvider as vectors } from '@molecule/api-ai-vector-store'
import { setProvider as embeddings } from '@molecule/api-ai-embeddings'
import { setProvider as ai } from '@molecule/api-ai'
import * as rag from '@molecule/api-ai-rag-qa'
const records = [
  { id: 'a', embedding: [1, 0], metadata: { n: 2 }, content: 'a' },
  { id: 'b', embedding: [0, 1], metadata: { n: 1 } },
  { id: 'c', embedding: [0, 0] },
  { id: 'd', embedding: [-1, -1], metadata: { n: 3 } },
]
const groups = []
for (const metric of ['cosine', 'inner_product', 'euclidean']) {
  const collection = metric
  await provider.createCollection({ name: metric, metric, dimension: 2 })
  await provider.upsert({ collection, records })
  const tests = []
  for (const op of ['eq', 'ne', 'gt', 'lt', 'gte', 'lte', 'in', null]) {
    const query = {
      collection,
      embedding: [1, 0],
      ...(op ? { filter: [{ field: 'n', operator: op, value: op === 'in' ? [1, 3] : 2 }] } : {}),
    }
    tests.push({ query, hits: await provider.query(query) })
  }
  for (const opts of [{ topK: 1 }, { minScore: 0.6 }, { topK: 0 }, { topK: -1 }]) {
    const query = { collection, embedding: [1, 0], ...opts }
    tests.push({ query, hits: await provider.query(query) })
  }
  const errors = []
  for (const op of [
    () => provider.createCollection({ name: metric, dimension: 3 }),
    () =>
      provider.upsert({
        collection,
        records: [
          { id: 'ok', embedding: [1, 2] },
          { id: 'x', embedding: [1] },
        ],
      }),
    () => provider.query({ collection: 'missing', embedding: [1, 0] }),
  ]) {
    try {
      await op()
    } catch (e) {
      errors.push(e.message)
    }
  }
  await provider.delete({ collection, ids: ['a'] })
  const fetched = await provider.fetch({ collection, ids: ['ok', 'b', 'a', 'c', 'b'] })
  groups.push({ metric, tests, errors, fetched })
}
const names = await provider.listCollections()
for (const name of names) await provider.deleteCollection(name)
const collection = 'docs'
await provider.createCollection({ name: collection, dimension: 2 })
vectors(provider)
embeddings({
  name: 'fixture',
  embedDocuments: async (texts) => texts.map((_, i) => [i + 1, 1]),
  embedQuery: async () => [1, 0],
})
const prompts = []
ai({
  name: 'fixture',
  async *chat(opts) {
    prompts.push(opts)
    yield { type: 'text', content: '[1]' }
    yield { type: 'text', content: ' answer' }
  },
})
const chunks = []
for (const text of [
  '',
  '   ',
  'First paragraph.\n\nSecond here! Third? Another sentence.',
  'short',
  'long text. '.repeat(20),
]) {
  for (const opts of [
    { maxChars: 19, overlap: 3 },
    { maxChars: 13, overlap: 0, preferParagraphs: false },
    {},
  ])
    chunks.push({ text, opts, parts: rag.chunkText(text, opts) })
}
const doc = {
  collection,
  documentId: 'D',
  text: 'First paragraph.\n\nSecond here! Third? Another sentence.',
  chunking: { maxChars: 19, overlap: 3 },
  metadata: { document_id: 'overwrite', source: 'demo' },
}
const ids = await rag.indexDocument(doc)
const hits = await rag.retrieve({ collection, query: 'q' })
const answers = []
for (const opts of [
  { collection, question: 'q' },
  {
    collection,
    question: 'q',
    topK: 1,
    promptTemplate: '{{QUESTION}} -> {{CONTEXT}}',
    model: 'test',
    temperature: 0.6,
  },
  { collection, question: 'q', filter: [{ field: 'source', operator: 'eq', value: 'missing' }] },
]) {
  answers.push({ opts, answer: await rag.answerQuestion(opts) })
}
await rag.deleteDocument({ collection, documentId: 'D' })
console.log(
  JSON.stringify({
    name: provider.name,
    records,
    groups,
    names,
    chunks,
    doc,
    ids,
    hits,
    answers,
    prompts,
    remaining: await provider.fetch({ collection, ids }),
  }),
)
