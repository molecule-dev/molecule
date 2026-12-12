import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const { name, index } = JSON.parse(readFileSync(0, 'utf8'))
assert.match(index, /^contract[a-f0-9]{32}$/)
const { createProvider } = await import('@molecule/api-search-' + name)
const meili = name === 'meilisearch'
const host = process.env.MOLECULE_TEST_MEILISEARCH
const url = new URL(process.env.MOLECULE_TEST_TYPESENSE)
const search = createProvider(
  meili
    ? { host, apiKey: '' }
    : {
        nodes: [{ host: url.hostname, port: Number(url.port), protocol: 'http' }],
        apiKey: process.env.MOLECULE_TEST_TYPESENSE_KEY,
      },
)
const schema = {
  fields: { title: 'text', group: 'keyword', price: 'number' },
  searchableFields: ['title'],
  filterableFields: ['group'],
  sortableFields: ['price'],
}
const docs = [
  { id: 'one', document: { title: 'Lunar <stone> & gold', group: 'blue', price: 1 } },
  { id: 'two', document: { title: 'Lunar orbit', group: 'blue', price: 2 } },
]
const queries = [
  { text: 'lunar' },
  { text: 'lunar', page: 2, perPage: 1, sort: [{ field: 'price', direction: 'desc' }] },
  { text: 'lunar', highlight: true, filters: { group: 'blue' }, facets: ['group'] },
  { text: 'absent' },
  { text: 'lunar', perPage: 0 },
  { text: 'lunar', perPage: 300 },
]
const result = {}
await search.createIndex(index, schema)
try {
  await search.createIndex(index, schema)
  result.empty = await search.bulkIndex(index, [])
  result.bulk = await search.bulkIndex(index, docs)
  result.queries = []
  for (const query of queries) {
    const { processingTimeMs, ...response } = await search.search(index, query)
    assert.ok(Number.isFinite(processingTimeMs) && processingTimeMs >= 0)
    result.queries.push([query, response])
  }
  result.suggest = await search.suggest(index, 'lun', { fields: ['title'], limit: 1, fuzzy: true })
  result.doc = await search.getDocument(index, 'one')
  await search.delete(index, 'one')
  result.after = await search.getDocument(index, 'one')
  await search.index(index, 'one', docs[0].document)
  result.errors = []
  for (const query of [
    { text: 'x', page: 0 },
    { text: 'x', perPage: -1 },
    { text: 'x', filters: { 'bad field': 'x' } },
  ]) {
    await assert.rejects(search.search(index, query), (e) => {
      result.errors.push([query, e.message])
      return true
    })
  }
  console.log(JSON.stringify({ schema, docs, result }))
} finally {
  await search.deleteIndex(index)
}
