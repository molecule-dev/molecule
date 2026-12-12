import { strict as assert } from 'node:assert'
// Compare the exact IEEE 754 representation of JS Number values, including large integer scores.
function bits(items) {
  for (const item of items) {
    assert.equal(typeof item.score, 'number')
    const bytes = Buffer.alloc(8)
    bytes.writeDoubleBE(item.score)
    item.score = bytes.toString('hex')
  }
}
const [kind, index] = process.argv.slice(2)
try {
  const { createProvider } = await import('@molecule/api-search-' + kind)
  const p = createProvider()
  assert.deepEqual(await p.getDocument(index, 'java'), {
    title: 'Molecule <world> & test',
    category: 'book',
  })
  await p.index(index, 'node', { title: 'Molecule npm', category: 'book' })
  const docs = [
    { id: 'three', document: { title: 'Molecule flowers', category: 'garden' } },
    { id: 'four', document: { title: 'Other book', category: 'book' } },
  ]
  const bulk = await p.bulkIndex(index, docs)
  assert.equal(bulk.indexed, 2)
  const queries = [
    {
      text: 'Molecule',
      filters: { category: 'book' },
      facets: ['category'],
      highlight: true,
      sort: [{ field: 'category', direction: 'asc' }],
    },
    { text: 'Molecule', page: 2, perPage: 1 },
    { text: '', perPage: 300 },
    { text: 'nonexistent' },
    { text: '', perPage: 0 },
  ]
  const results = []
  for (const q of queries) {
    const { processingTimeMs, ...result } = await p.search(index, q)
    assert.ok(processingTimeMs >= 0)
    bits(result.hits)
    results.push(result)
  }
  const errors = []
  for (const q of [
    { text: 'x', page: 0 },
    { text: 'x', perPage: -1 },
    { text: 'x', filters: { 'bad field': 'x' } },
  ])
    try {
      await p.search(index, q)
    } catch (e) {
      errors.push(e.message)
    }
  const suggestions = await p.suggest(index, 'Mol', { fields: ['title'], limit: 3, fuzzy: true })
  assert.ok(suggestions.length)
  bits(suggestions)
  const doc = await p.getDocument(index, 'node')
  await p.delete(index, 'four')
  assert.equal(await p.getDocument(index, 'four'), null)
  console.log(JSON.stringify({ queries, results, suggestions, bulk, docs, doc, errors }))
} catch (e) {
  console.error(
    'Search reference failed',
    kind,
    e.constructor.name,
    e.httpStatus ?? '',
    e.stack
      ?.split('\n')
      .filter((l) => l.includes('at file:'))
      .map((l) => l.split('/').pop()),
  )
  process.exitCode = 1
}
