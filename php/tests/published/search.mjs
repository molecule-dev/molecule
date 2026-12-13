import { text as readStdin } from 'node:stream/consumers'
import { createProvider as meili } from '@molecule/api-search-meilisearch'
import { createProvider as typesense } from '@molecule/api-search-typesense'
const { kind, name, schema, first, docs, query } = JSON.parse(await readStdin(process.stdin))
const provider =
  kind === 'typesense'
    ? typesense({ nodes: [{ host: '127.0.0.1', port: 8108, protocol: 'http' }], numRetries: 0 })
    : meili({ host: 'http://127.0.0.1:7700', taskTimeoutMs: 60000 })
await provider.createIndex(name, schema)
try {
  await provider.index(name, 'one', first)
  const result = [
    await provider.bulkIndex(name, []),
    await provider.bulkIndex(name, docs),
    await provider.getDocument(name, 'one'),
  ]
  const { processingTimeMs, ...page } = await provider.search(name, query)
  if (!(processingTimeMs >= 0)) throw new Error('Bad search timing')
  result.push(page, await provider.suggest(name, 'mole', { fields: ['title'], limit: 2 }))
  for (const invalid of [
    { text: '', page: 0 },
    { text: '', filters: { 'bad field': 'x' } },
  ]) {
    try {
      await provider.search(name, invalid)
      throw new Error('Allowed invalid request')
    } catch (e) {
      result.push(e.message)
    }
  }
  await provider.delete(name, 'one')
  result.push(await provider.getDocument(name, 'one'))
  process.stdout.write(JSON.stringify(result))
} finally {
  await provider.deleteIndex(name)
}
