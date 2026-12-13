import { text as readStdin } from 'node:stream/consumers'
import assert from 'node:assert/strict'
import * as rag from '@molecule/api-ai-rag-qa'
import { setProvider as setChat } from '@molecule/api-ai'
import { setProvider as setVectors } from '@molecule/api-ai-vector-store'
import { setProvider as setEmbeddings } from '@molecule/api-ai-embeddings'
delete process.env.CHROMA_API_KEY
const { createProvider } = await import('@molecule/api-ai-vector-store-chroma')
const url = new URL(process.env.MOLECULE_TEST_CHROMA)
const prefix = await readStdin(process.stdin)
assert.match(prefix, /^rag[a-f0-9]{32}_$/)
const client = createProvider({
  host: url.hostname,
  port: Number(url.port),
  collectionPrefix: prefix,
})
const chunks = []
for (const text of [
  '',
  '  ',
  'short',
  'a longer sentence. More words! Why?\n\nAnother paragraph with a long line.',
])
  for (const maxChars of [8, 17, 28])
    for (const overlap of [0, 4, 10])
      for (const preferParagraphs of [true, false]) {
        const options = { maxChars, overlap, preferParagraphs }
        chunks.push([text, options, rag.chunkText(text, options)])
      }
const collection = 'notes'
const calls = []
setVectors(client)
setEmbeddings({
  embedDocuments: async (docs) => docs.map((_, i) => (i === 0 ? [1, 0] : [0, 1])),
  embedQuery: async () => [1, 0],
})
setChat({
  name: 'fixture',
  async *chat(opts) {
    calls.push(opts)
    yield { type: 'text', content: 'answer' }
    yield { type: 'usage' }
  },
})
await client.createCollection({ name: collection, dimension: 2, metric: 'cosine' })
try {
  const ids = await rag.indexDocument({
    collection,
    documentId: 'doc',
    text: 'alpha beta gamma',
    metadata: { tag: 'sample' },
    chunking: { maxChars: 10, overlap: 0 },
  })
  const input = { collection, question: 'what?', topK: 2 }
  const answer = await rag.answerQuestion(input)
  const custom = await rag.answerQuestion({
    ...input,
    model: 'fixture',
    temperature: 0.1,
    promptTemplate: '{{QUESTION}} -> {{CONTEXT}}',
  })
  await rag.deleteDocument({ collection, documentId: 'doc', maxChunks: 3 })
  const empty = await rag.answerQuestion(input)
  console.log(JSON.stringify({ chunks, ids, answer, custom, empty, calls }))
} finally {
  await client.deleteCollection(collection)
}
