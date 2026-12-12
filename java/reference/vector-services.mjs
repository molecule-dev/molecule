import { createProvider } from '@molecule/api-ai-vector-store-chroma'
import { strict as assert } from 'node:assert'
const pg = process.argv[3] === 'pgvector'
const url = new URL(process.env.CHROMA_URL ?? 'http://localhost:8000')
const module = await import('@molecule/api-ai-vector-store-pgvector')
const p = pg
  ? module.createProvider({ tablePrefix: process.argv[2] })
  : createProvider({
      host: url.hostname,
      port: Number(url.port),
      collectionPrefix: process.argv[2],
    })
const groups = []
for (const collection of ['cosine', 'euclidean', 'inner_product']) {
  const java = await p.fetch({ collection, ids: ['java'] })
  assert.equal(java[0].content, 'Java 世界')
  assert.deepEqual(java[0].metadata, { n: 1, active: true, ...(pg ? { ignored: ['x'] } : {}) })
  await p.upsert({
    collection,
    records: [{ id: 'node', embedding: [0, 1], metadata: { n: 2, active: true }, content: 'Node' }],
  })
  const tests = []
  for (const filter of [
    undefined,
    [{ field: 'n', operator: 'gt', value: 1 }],
    [
      { field: 'n', operator: 'in', value: [1, 2] },
      { field: 'active', operator: 'eq', value: true },
    ],
  ]) {
    const query = { collection, embedding: [1, 0], topK: 2, filter }
    tests.push({ query, hits: await p.query(query) })
  }
  groups.push({ collection, tests, fetched: await p.fetch({ collection, ids: ['node', 'java'] }) })
}
const limits = pg ? [0, 1.9, -1, 10001, Infinity].map(module.clampTopK) : []
console.log(
  JSON.stringify({ name: p.name, collections: await p.listCollections(), groups, limits }),
)
if (pg) await p.destroy()
