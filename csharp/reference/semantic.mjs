import { text as readStdin } from 'node:stream/consumers'
import assert from 'node:assert/strict'
import { setProvider as setVectors } from '@molecule/api-ai-vector-store'
import { setProvider as setEmbeddings } from '@molecule/api-ai-embeddings'
delete process.env.CHROMA_API_KEY
const { createProvider } = await import('@molecule/api-ai-vector-store-chroma')
const url = new URL(process.env.MOLECULE_TEST_CHROMA)
const prefix = await readStdin(process.stdin)
assert.match(prefix, /^sem[a-f0-9]{32}_$/)
const client = createProvider({
  host: url.hostname,
  port: Number(url.port),
  collectionPrefix: prefix,
})
import { indexDocuments, search, removeDocuments } from '@molecule/api-semantic-search'
const collection = 'docs'
const calls = []
const empty = await indexDocuments({ collection, documents: [] })
setVectors(client)
const vector = (text) => (text.startsWith('a') ? [1, 0] : [0, 1])
setEmbeddings({
  embedDocuments: async (docs) => docs.map(vector),
  embedQuery: async (text) => vector(text),
  embed: async ({ input, model }) => {
    calls.push({ input, model })
    return { embeddings: [input].flat().map(vector) }
  },
})
try {
  const documents = [
    { id: 'a', text: 'alpha', metadata: { tag: 'one' } },
    { id: 'b', text: 'beta', metadata: { tag: 'two' } },
  ]
  const first = await indexDocuments({ collection, documents })
  const model = 'custom'
  const second = await indexDocuments({
    collection,
    documents: [{ ...documents[1], text: 'bravo' }],
    model,
  })
  const all = await search({ collection, query: 'a' })
  const filtered = await search({
    collection,
    query: 'b',
    filter: [{ field: 'tag', operator: 'eq', value: 'one' }],
  })
  const scored = await search({ collection, query: 'b', minScore: 0.4, model })
  const top = await search({ collection, query: 'a', topK: 1 })
  await removeDocuments({ collection, ids: ['a'] })
  const remaining = await search({ collection, query: 'b' })
  console.log(
    JSON.stringify({ empty, first, second, all, filtered, scored, top, remaining, calls }),
  )
} finally {
  await client.deleteCollection(collection)
}
