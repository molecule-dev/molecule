import { text as readStdin } from 'node:stream/consumers'
const { kind, prefix, records, queries } = JSON.parse(await readStdin(process.stdin))
const api = await import('@molecule/api-ai-vector-store-' + kind)
const provider =
  kind === 'memory'
    ? api.provider
    : kind === 'chroma'
      ? api.createProvider({
          host: '127.0.0.1',
          port: Number(new URL(process.env.MOLECULE_TEST_CHROMA_URL).port),
          apiKey: '',
          collectionPrefix: prefix,
        })
      : api.createProvider({
          connectionString: process.env.MOLECULE_TEST_POSTGRESQL_URL,
          tablePrefix: prefix,
        })
const output = {}
try {
  for (const metric of ['cosine', 'euclidean', 'inner_product']) {
    const collection = 'case_' + metric
    await provider.createCollection({ name: collection, dimension: 3, metric })
    try {
      await provider.upsert({ collection, records })
      await provider.upsert({ collection, records: [records[1]] })
      const result = []
      for (const query of queries) result.push(await provider.query({ collection, ...query }))
      const fetched = await provider.fetch({ collection, ids: ['a', 'missing'] })
      await provider.delete({ collection, ids: ['a'] })
      const after = await provider.fetch({ collection, ids: ['a'] })
      output[metric] = { collections: await provider.listCollections(), result, fetched, after }
    } finally {
      await provider.deleteCollection(collection)
    }
  }
  if (kind === 'memory') {
    const errors = []
    const name = 'size'
    await provider.createCollection({ name, dimension: 3 })
    for (const run of [
      () => provider.createCollection({ name, dimension: 2 }),
      () =>
        provider.upsert({ collection: name, records: [records[0], { id: 'bad', embedding: [1] }] }),
      () => provider.query({ collection: 'other', embedding: [1] }),
    ]) {
      try {
        await run()
      } catch (e) {
        errors.push(e.message)
      }
    }
    output.errors = errors
    output.atomic = await provider.fetch({ collection: name, ids: ['a'] })
    await provider.deleteCollection(name)
  }
  if (kind === 'pgvector') output.limits = [0, 1.8, 10001, -1, 'abc'].map(api.clampTopK)
  console.log(JSON.stringify(output))
} finally {
  await provider.destroy?.()
}
