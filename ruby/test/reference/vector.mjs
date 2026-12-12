import { provider as memory } from '@molecule/api-ai-vector-store-memory'
import { createProvider as pgvector } from '@molecule/api-ai-vector-store-pgvector'
import { createProvider as chroma } from '@molecule/api-ai-vector-store-chroma'
const [name, prefix, mode] = process.argv.slice(2)
const url = new URL(process.env.CHROMA_URL)
const p =
  name === 'memory'
    ? memory
    : name === 'pgvector'
      ? pgvector({
          connectionString: process.env.MOLECULE_TEST_POSTGRESQL_URL,
          tablePrefix: prefix,
        })
      : chroma({ host: url.hostname, port: Number(url.port), collectionPrefix: prefix })
const records = [
  { id: 'a', embedding: [1, 0], metadata: { n: 2, type: 'A' }, content: 'one' },
  { id: 'b', embedding: [0, 1], metadata: { n: 4, type: 'B' }, content: 'two' },
  { id: 'c', embedding: [-1, 0], metadata: { n: 6, type: 'C' } },
]
const collection = 'items'
const ids = ['a', 'b', 'c']
const out = {}
try {
  if (mode === 'read') {
    out.fetched = await p.fetch({ collection, ids: ['a'] })
    await p.upsert({ collection, records: [records[1]] })
  } else {
    for (const metric of ['cosine', 'euclidean', 'inner_product']) {
      await p.createCollection({ name: collection, dimension: 2, metric })
      try {
        await p.upsert({ collection, records })
        const ops = [['listCollections'], ['fetch', { collection, ids: ['a'] }]]
        const query = { collection, embedding: [1, 0] }
        for (const [operator, value] of [
          ['eq', 2],
          ['ne', 2],
          ['gt', 2],
          ['gte', 4],
          ['lt', 4],
          ['lte', 4],
          ['in', [2, 6]],
        ]) {
          ops.push(['query', { ...query, filter: [{ field: 'n', operator, value }] }])
        }
        ops.push(
          ['query', { ...query, topK: 2 }],
          ['query', { ...query, minScore: 0.6 }],
          [
            'query',
            {
              ...query,
              filter: [
                { field: 'n', operator: 'gte', value: 2 },
                { field: 'type', operator: 'eq', value: 'A' },
              ],
            },
          ],
        )
        ops.push(['delete', { collection, ids: ['b'] }], ['fetch', { collection, ids: ['b'] }])
        if (name === 'memory')
          ops.push(
            ['createCollection', { name: collection, dimension: 3 }],
            ['upsert', { collection, records: [records[1], { id: 'd', embedding: [1] }] }],
            ['fetch', { collection, ids: ['b'] }],
            ['query', { ...query, filter: [{ field: 'n', operator: 'unknown', value: 1 }] }],
          )
        const results = []
        for (const [op, params] of ops) {
          try {
            results.push(await p[op](params))
          } catch (e) {
            if (name !== 'memory') throw e
            results.push(e.message)
          }
        }
        out[metric] = { ops, results }
      } finally {
        await p.deleteCollection(collection)
      }
    }
  }
  process.stdout.write(JSON.stringify({ out, records }) + '\n')
} finally {
  await p.destroy?.()
}
