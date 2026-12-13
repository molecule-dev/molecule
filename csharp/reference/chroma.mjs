import { text as readStdin } from 'node:stream/consumers'
import assert from 'node:assert/strict'
delete process.env.CHROMA_API_KEY
const { createProvider } = await import('@molecule/api-ai-vector-store-chroma')
const url = new URL(process.env.MOLECULE_TEST_CHROMA)
const { prefix } = JSON.parse(await readStdin(process.stdin))
assert.match(prefix, /^contract[a-f0-9]{32}_$/)
const client = createProvider({
  host: url.hostname,
  port: Number(url.port),
  collectionPrefix: prefix,
})
const records = [
  {
    id: 'east',
    embedding: [1, 0],
    content: 'east & 東',
    metadata: { city: 'A', active: true, rank: 1, ignored: [0] },
  },
  { id: 'north', embedding: [0, 1], metadata: { city: 'B', active: false, rank: 2 } },
]
const results = []
for (const metric of ['cosine', 'euclidean', 'inner_product']) {
  const collection = 'directions'
  await client.createCollection({ name: collection, dimension: 2, metric })
  try {
    const list = await client.listCollections()
    await client.upsert({ collection, records })
    const ids = records.map((record) => record.id)
    const fetch = await client.fetch({ collection, ids })
    const queries = []
    for (const options of [
      {},
      { minScore: 0.6 },
      {
        topK: 1,
        filter: [
          { field: 'rank', operator: 'gte', value: 1 },
          { field: 'city', operator: 'eq', value: 'B' },
        ],
      },
    ]) {
      const params = { collection, embedding: [1, 0], ...options }
      queries.push([params, await client.query(params)])
    }
    await client.delete({ collection, ids: ['east'] })
    results.push({
      metric,
      collection,
      list,
      fetch,
      queries,
      remaining: await client.fetch({ collection, ids }),
    })
  } finally {
    await client.deleteCollection(collection)
  }
}
console.log(JSON.stringify({ records, results }))
