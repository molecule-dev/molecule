import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [stage, schema, tablePrefix] = process.argv.slice(2)
const connectionString = process.env.MOLECULE_TEST_POSTGRESQL_URL
assert.match(schema, /^rust-[a-f0-9]{32}$/)
assert.match(tablePrefix, /^rust-[a-f0-9]{32}_$/)
assert.match(new URL(connectionString).pathname, /^\/rust-/)

const { createProvider } = await import(pathToFileURL(process.env.MOLECULE_TEST_PGVECTOR_JS_MODULE))
const provider = createProvider({ connectionString, schema, tablePrefix, poolSize: 2 })

try {
  const collection = 'rust-from-node'
  if (stage === 'seed') {
    assert.equal(provider.name, 'pgvector')
    await provider.upsert({ collection: 'rust-absent', records: [] })
    assert.deepEqual(await provider.fetch({ collection: 'rust-absent', ids: [] }), [])
    await provider.delete({ collection: 'rust-absent', ids: [] })
    await provider.createCollection({ name: collection, dimension: 2, metric: 'euclidean' })
    await provider.createCollection({ name: collection, dimension: 2, metric: 'cosine' })
    await assert.rejects(
      provider.createCollection({ name: collection, dimension: 3, metric: 'cosine' }),
      /already exists with dimension 2/,
    )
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
  } else if (stage === 'compare-filters') {
    const cases = [
      [{ field: 'group', operator: 'eq', value: 'rust-source' }, true],
      [{ field: 'group', operator: 'eq', value: false }, false],
      [{ field: 'group', operator: 'ne', value: 'rust-other' }, true],
      [{ field: 'priority', operator: 'gt', value: 4 }, true],
      [{ field: 'priority', operator: 'gte', value: 5 }, true],
      [{ field: 'priority', operator: 'lt', value: 6 }, true],
      [{ field: 'priority', operator: 'lte', value: 4 }, false],
      [{ field: 'priority', operator: 'in', value: [0, '5'] }, true],
      [{ field: 'group', operator: 'in', value: ['rust-other'] }, false],
    ]
    const comparisons = []
    for (const [condition, shouldMatch] of cases) {
      const matches = await provider.query({ collection, embedding: [1, 0], filter: [condition] })
      assert.deepEqual(
        matches.map(({ record }) => record.id),
        shouldMatch ? ['rust-node-near'] : [],
      )
      comparisons.push([condition, matches])
    }
    process.stdout.write(JSON.stringify(comparisons))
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
