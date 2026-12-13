import assert from 'node:assert/strict'
const [kind, prefix, phase] = process.argv.slice(2)
const p =
  kind === 'pgvector'
    ? (await import('@molecule/api-ai-vector-store-pgvector')).createProvider({
        connectionString: 'postgres://postgres:postgres@127.0.0.1:5432/postgres',
        tablePrefix: prefix,
      })
    : kind === 'memory'
      ? (await import('@molecule/api-ai-vector-store-memory')).provider
      : (await import('@molecule/api-ai-vector-store-chroma')).createProvider({
          host: '127.0.0.1',
          port: 8100,
          apiKey: '',
          collectionPrefix: prefix,
        })
if (kind === 'chroma') {
  const warn = console.warn
  console.warn = (...args) => {
    if (
      !String(args[0]).includes('Cannot instantiate a collection with the DefaultEmbeddingFunction')
    )
      warn(...args)
  }
}
const records = [
  { id: 'a', embedding: [1, 0], metadata: { n: 2, x: 'red' }, content: 'first' },
  { id: 'b', embedding: [0, 1], metadata: { n: 3, x: 'blue' } },
  { id: 'c', embedding: [-1, 0], metadata: { n: 4, x: 'red' }, content: 'last' },
]
const result = { name: p.name, rows: [], records }
const error = async (f) => {
  try {
    await f()
  } catch (e) {
    return e.message
  }
  throw Error('expected rejection')
}
for (const metric of ['cosine', 'euclidean', 'inner_product']) {
  const collection = metric
  const params = { name: collection, dimension: 2, metric }
  if (phase === 'create') {
    await p.createCollection(params)
    await p.upsert({ collection, records })
  } else {
    const ids = ['a', 'b', 'c']
    assert.deepEqual((await p.fetch({ collection, ids })).map((x) => x.id).sort(), ['a', 'b', 'c'])
  }
  const base = { collection, embedding: [1, 0], topK: 3 }
  const filters = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in'].map((operator) => [
    { field: 'n', operator, value: operator === 'in' ? [2, 4] : 3 },
  ])
  filters.push([
    { field: 'x', operator: 'eq', value: 'red' },
    { field: 'n', operator: 'lt', value: 4 },
  ])
  const queries = [
    base,
    { ...base, topK: 1 },
    { ...base, minScore: 0.6 },
    ...filters.map((filter) => ({ ...base, filter })),
  ]
  const answers = []
  for (const query of queries) answers.push(await p.query(query))
  const ids = ['c', 'a', 'absent']
  const fetched = await p.fetch({ collection, ids })
  const row = { params, queries, answers, ids, fetched }
  if (kind === 'memory') {
    await p.createCollection(params)
    row.errors = [
      await error(() => p.createCollection({ ...params, dimension: 3 })),
      await error(() =>
        p.upsert({
          collection,
          records: [
            { ...records[0], id: 'aborted' },
            { id: 'invalid', embedding: [] },
          ],
        }),
      ),
      await error(() => p.query({ ...base, filter: [{ field: 'n', operator: 'bad', value: 0 }] })),
    ]
    assert.deepEqual(await p.fetch({ collection, ids: ['aborted'] }), [])
  }
  if (phase === 'verify' || kind === 'memory') {
    await p.delete({ collection, ids: ['b'] })
    row.remaining = await p.fetch({ collection, ids: ['a', 'b'] })
  }
  result.rows.push(row)
}
result.names = await p.listCollections()
if (kind === 'memory') {
  for (const name of result.names) await p.deleteCollection(name)
  result.missing = await error(() => p.query({ collection: 'absent', embedding: [] }))
  assert.deepEqual(await p.listCollections(), [])
}
if (kind === 'pgvector') {
  const { clampTopK } = await import('@molecule/api-ai-vector-store-pgvector')
  result.limits = [null, '3.5', 'bad', 1, 0, 9.3, -1, 10001].map((x) => [x, clampTopK(x)])
  await p.destroy()
}
console.log(JSON.stringify(result))
