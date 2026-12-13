import assert from 'node:assert/strict'
const [kind, index, phase] = process.argv.slice(2)
const { createProvider } = await import('@molecule/api-search-' + kind)
const p = createProvider(
  kind === 'meilisearch'
    ? { host: 'http://127.0.0.1:7700', apiKey: '' }
    : {
        nodes: [{ host: '127.0.0.1', protocol: 'http', port: 8108 }],
        apiKey: 'localtest',
        numRetries: 0,
      },
)
const result = {}
const schema = {
  fields: { title: 'text', price: 'number', available: 'boolean' },
  searchableFields: ['title'],
  filterableFields: ['available'],
  sortableFields: ['price'],
}
const docs = [
  { id: 'one', document: { title: '<b>small & blue umbrella</b>', price: 14, available: true } },
  { id: 'two', document: { title: 'red umbrella', price: 12, available: false } },
]
const queries = [
  { text: 'umbrella', sort: [{ field: 'price', direction: 'asc' }], page: 2, perPage: 1 },
  { text: 'umbrella', highlight: true, filters: { available: true }, facets: ['available'] },
  { text: '', perPage: 0 },
  { text: 'missing' },
  { text: 'umbrella', perPage: 270 },
]
if (phase === 'create') {
  await p.createIndex(index, schema)
  await p.index(index, 'seed', { title: 'coat', price: 42, available: true })
  result.schema = schema
  result.docs = docs
  result.seed = await p.getDocument(index, 'seed')
  result.empty = await p.bulkIndex(index, [])
  result.bulk = await p.bulkIndex(index, docs)
  await p.delete(index, 'one')
  result.missing = await p.getDocument(index, 'one')
  await p.bulkIndex(index, docs)
  result.queries = queries
  result.rows = []
  for (const q of queries) {
    const { processingTimeMs, ...row } = await p.search(index, q)
    assert(Number.isInteger(processingTimeMs) && processingTimeMs >= 0)
    result.rows.push(row)
  }
  result.options = { fields: ['title'], limit: 2, fuzzy: true }
  result.suggest = await p.suggest(index, 'umbr', result.options)

  result.errors = []
  for (const q of [
    { text: 'x', page: 0 },
    { text: 'x', perPage: -1 },
    { text: 'x', filters: { 'bad field': 'x' } },
  ]) {
    await assert.rejects(p.search(index, q), (e) => {
      result.errors.push([q, e.message])
      return true
    })
  }
  await p.delete(index, 'one')
} else {
  result.doc = await p.getDocument(index, 'one')
  result.missing = await p.getDocument(index, 'seed')
  await p.deleteIndex(index)
}
console.log(JSON.stringify(result))
