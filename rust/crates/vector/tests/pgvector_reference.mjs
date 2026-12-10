import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [stage, tablePrefix] = process.argv.slice(2)
const connectionString = process.env.MOLECULE_TEST_POSTGRESQL_URL
assert.match(tablePrefix, /^rust-[a-f0-9]{32}_$/)
assert.match(new URL(connectionString).pathname, /^\/rust-/)

const { createProvider } = await import(pathToFileURL(process.env.MOLECULE_TEST_PGVECTOR_JS_MODULE))
const provider = createProvider({ connectionString, tablePrefix, poolSize: 2 })

try {
  const collection = 'rust-from-node'
  if (stage === 'seed') {
    assert.equal(provider.name, 'pgvector')
    await provider.upsert({ collection: 'rust-absent', records: [] })
    assert.deepEqual(await provider.fetch({ collection: 'rust-absent', ids: [] }), [])
    await provider.delete({ collection: 'rust-absent', ids: [] })
    await provider.createCollection({ name: collection, dimension: 2, metric: 'euclidean' })
    await provider.createCollection({ name: collection, dimension: 2, metric: 'cosine' })
    await provider.upsert({
      collection,
      records: [
        {
          id: 'rust-node-near',
          embedding: [2, 0],
          metadata: { group: 'rust-source', priority: 5 },
          content: 'rust-original',
        },
        { id: 'rust-node-unadorned', embedding: [-1, 0] },
      ],
    })
    assert.deepEqual(await provider.listCollections(), [collection])
  } else {
    assert.equal(stage, 'verify')
    const native = 'rust-from-native'
    assert.deepEqual(await provider.listCollections(), [native, collection])
    assert.deepEqual(
      await provider.query({
        collection,
        embedding: [1, 0],
        topK: 2,
        minScore: 0.9,
        filter: [
          { field: 'group', operator: 'in', value: ['rust-updated'] },
          { field: 'priority', operator: 'gte', value: 7 },
        ],
      }),
      [
        {
          record: {
            id: 'rust-node-near',
            embedding: [1, 0],
            metadata: { group: 'rust-updated', priority: 7 },
            content: 'rust-edited',
          },
          score: 1,
        },
      ],
    )
    const matches = await provider.query({ collection: native, embedding: [1, 0], topK: 2 })
    assert.equal(matches.length, 1)
    assert.equal(matches[0].score, 3)
    assert.deepEqual(JSON.parse(JSON.stringify(matches[0].record)), {
      id: 'rust-native-first',
      embedding: [3, 0],
    })
    await provider.delete({ collection, ids: ['rust-node-unadorned'] })
    await provider.deleteCollection(native)
  }
} finally {
  await provider.destroy()
}
