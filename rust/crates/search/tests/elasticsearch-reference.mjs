import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [modulePath, endpoint] = process.argv.slice(2)
const url = new URL(endpoint)
assert.equal(url.hostname, '127.0.0.1')
const { createProvider } = await import(pathToFileURL(modulePath))
const provider = createProvider({
  node: endpoint,
  indexPrefix: 'rust-suite',
  apiKey: 'rust-fixture-key',
  requestTimeout: 2_000,
  maxRetries: 1,
})

const schema = {
  fields: { title: 'text', scope: 'keyword', rating: 'number' },
  filterableFields: ['scope'],
}
await provider.createIndex('records', schema)
await provider.createIndex('records', schema)
await provider.index('records', 'rust-input', { title: 'Rust input' })
assert.deepEqual(await provider.getDocument('records', 'rust-input'), { title: 'Rust document' })
assert.equal(await provider.getDocument('records', 'rust-absent'), null)
const bulk = await provider.bulkIndex('records', [
  { id: 'rust-first', document: { title: 'first' } },
  { id: 'rust-second', document: { title: 'second' } },
])
assert.equal(bulk.indexed, 1)
assert.equal(bulk.failed, 1)
assert.equal(bulk.errors['rust-second'], 'Elasticsearch rejected the document.')

const search = await provider.search('records', {
  text: 'rust',
  page: 2,
  perPage: 5,
  filters: { scope: 'rust-fixture' },
  facets: ['scope'],
  highlight: true,
  sort: [{ field: 'rating', direction: 'desc' }],
})
assert.equal(search.total, 17)
assert.deepEqual(search.hits[0].highlights, { title: ['<em>Rust</em> document'] })
assert.deepEqual(search.facets.scope, [{ value: 'rust-fixture', count: 17 }])
assert.equal((await provider.search('records', { text: '\uFEFF', highlight: true })).total, 1)
assert.deepEqual(
  await provider.suggest('records', 'ru', { limit: 2, fields: ['title'], fuzzy: true }),
  [{ text: 'Rust first numeric field', score: 9.5 }],
)
await provider.delete('records', 'rust-input')
await provider.deleteIndex('records')
