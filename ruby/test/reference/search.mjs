import { createProvider as meili } from '@molecule/api-search-meilisearch'
import { createProvider as typesense } from '@molecule/api-search-typesense'
import { createProvider as postgres } from '@molecule/api-search-postgres'
import { createProvider as sqlite } from '@molecule/api-search-sqlite'
import { createPool as sqlitePool } from '@molecule/api-database-sqlite'
import * as db from '@molecule/api-database'
import { createPool } from '@molecule/api-database-postgresql'
const [name, index] = process.argv.slice(2)
if (name === 'postgres')
  db.setPool(createPool({ connectionString: process.env.MOLECULE_TEST_POSTGRESQL_URL, ssl: false }))
if (name === 'sqlite') db.setPool(sqlitePool({ path: ':memory:' }))
const p =
  name === 'sqlite'
    ? sqlite()
    : name === 'postgres'
      ? postgres({ tablePrefix: index + '_' })
      : (name === 'meilisearch' ? meili : typesense)()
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
        !/^(page must be a safe integer of at least 1|Invalid search page or perPage|Invalid (Meilisearch|Typesense) filter field)$/.test(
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
  if (name === 'sqlite') await db.end()
  if (name === 'postgres') {
    if (!/^npmruby[a-f0-9]+$/.test(index)) throw new Error('Bad test index')
    await db.query('DROP TABLE "' + index + '_schema_meta"')
    await db.end()
  }
}
