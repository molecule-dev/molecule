import { text as readStdin } from 'node:stream/consumers'
import { provider } from '@molecule/api-ai-vector-store-memory'
import { createProvider } from '@molecule/api-ai-vector-store-pgvector'
import assert from 'node:assert/strict'
const { prefix, connectionString } = JSON.parse(await readStdin(process.stdin))
assert.match(prefix, /^v[a-f0-9]{32}_$/)
const client = connectionString
  ? createProvider({ connectionString, tablePrefix: prefix })
  : provider
const records = [
  {
    id: 'a',
    embedding: [2, 0],
    metadata: { n: 2, label: "one's", flag: true },
    content: 'hello 🌎',
  },
  { id: 'b', embedding: [1, 1], metadata: { n: 3, label: 'two', flag: false } },
  { id: 'c', embedding: [-1, 2], metadata: { n: 4, label: 'three' }, content: '' },
  { id: 'd', embedding: [-2, 0] },
]
if (!connectionString) records.push({ id: 'zero', embedding: [0, 0] })
const results = []
async function error(fn) {
  try {
    await fn()
  } catch (err) {
    return err.message
  }
  throw new Error('Expected failure')
}
try {
  for (const metric of ['cosine', 'euclidean', 'inner_product']) {
    const collection = 'm-' + metric
    const params = { name: collection, metric, dimension: 2 }
    const missing = await error(() => client.query({ collection, embedding: [1, 0] }))
    await client.createCollection(params)
    try {
      await client.createCollection(params)
      const mismatch = await error(() => client.createCollection({ ...params, dimension: 3 }))
      const ids = ['a', 'b', 'c', 'd', 'zero', 'unknown', 'b']
      const list = await client.listCollections()
      const invalid = await error(() =>
        client.upsert({ collection, records: [records[0], { id: 'bad', embedding: [1] }] }),
      )
      assert.deepEqual(await client.fetch({ collection, ids }), [])
      await client.upsert({ collection, records: structuredClone(records) })
      const queries = []
      const query = async (opts) => {
        const q = { collection, embedding: [1, 0.2], ...opts }
        queries.push([q, await client.query(q)])
      }
      for (const topK of [0, -1, 1, 2, 10001]) await query({ topK })
      for (const minScore of [-1, 0, 0.3, 1]) await query({ minScore })
      for (const operator of ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in'])
        await query({ filter: [{ field: 'n', operator, value: operator === 'in' ? [2, 4] : 3 }] })
      for (const [field, value] of [
        ['flag', true],
        ['label', "one's"],
        ['missing', 'x'],
      ])
        await query({ filter: [{ field, operator: 'eq', value }] })
      await query({
        filter: [
          { field: 'n', operator: 'gte', value: 3 },
          { field: 'n', operator: 'lt', value: 4 },
        ],
      })
      const unsupported = await error(() =>
        client.query({
          collection,
          embedding: [1, 0],
          filter: [{ field: 'n', operator: 'bad', value: 1 }],
        }),
      )
      const fetch = await client.fetch({ collection, ids })
      await client.upsert({ collection, records: [{ id: 'b', embedding: [3, 4] }] })
      await client.delete({ collection, ids: ['a', 'unknown'] })
      const remaining = await client.fetch({ collection, ids })
      results.push({
        metric,
        collection,
        queries,
        ids,
        list,
        fetch,
        remaining,
        missing,
        mismatch,
        invalid,
        unsupported,
      })
    } finally {
      await client.deleteCollection(collection)
    }
  }
  assert.deepEqual(await client.listCollections(), [])
  process.stdout.write(JSON.stringify({ records, results }))
} finally {
  await client.destroy?.()
}
