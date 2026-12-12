import { createProvider as meili } from '@molecule/api-search-meilisearch'
import { createProvider as typesense } from '@molecule/api-search-typesense'
const [name, index] = process.argv.slice(2)
const p = (name === 'meilisearch' ? meili : typesense)()
const schema = {
  fields: { title: 'keyword', category: 'keyword', price: 'number' },
  searchableFields: ['title'],
  filterableFields: ['category'],
  sortableFields: ['price'],
}
const docs = [
  { id: 'one', document: { title: 'Ruby & <Rails>', category: 'alpha', price: 20 } },
  { id: 'two', document: { title: 'Ruby guide', category: 'beta', price: 10 } },
  { id: 'three', document: { title: 'Guide', category: 'beta', price: 5 } },
]
const seq = [
  ['createIndex', schema],
  ['index', docs[0].id, docs[0].document],
  ['bulkIndex', docs.slice(1)],
  ['bulkIndex', []],
  ['getDocument', 'one'],
  ['getDocument', 'unknown'],
  [
    'search',
    {
      text: 'Ruby',
      highlight: true,
      sort: [{ field: 'price', direction: 'asc' }],
      facets: ['category'],
    },
  ],
  ['search', { text: 'Ruby', filters: { category: 'alpha' } }],
  ['search', { text: '', page: 2, perPage: 1, sort: [{ field: 'price', direction: 'asc' }] }],
  ['search', { text: 'Ruby', perPage: 0 }],
  ['search', { text: 'Ruby', page: 0 }],
  ['search', { text: 'x', filters: { 'invalid field': 'y' } }],
  ['suggest', 'Rub', { fields: ['title'], limit: 1, fuzzy: true }],
  ['delete', 'two'],
  ['getDocument', 'two'],
]
const results = []
await p.createIndex(index, schema)
try {
  for (const [op, ...args] of seq) {
    try {
      const row = await p[op](index, ...args)
      if (op === 'search') {
        if (!Number.isFinite(row.processingTimeMs) || row.processingTimeMs < 0)
          throw new Error('Invalid timer')
        delete row.processingTimeMs
      }
      results.push(row)
    } catch (e) {
      if (
        !/^(Invalid search page or perPage|Invalid (Meilisearch|Typesense) filter field)$/.test(
          e.message,
        )
      )
        throw e
      results.push(e.message)
    }
  }
  console.log(JSON.stringify({ seq, results }))
} finally {
  await p.deleteIndex(index)
}
