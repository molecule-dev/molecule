import { setPool } from '@molecule/api-database'
import { createPool } from '@molecule/api-database-postgresql'
import { createProvider } from '@molecule/api-search-postgres'
const connectionString = process.env.MOLECULE_TEST_POSTGRESQL_URL
if (
  new URL(connectionString).hostname !== '127.0.0.1' ||
  !/^contract_[0-9a-f]+_$/.test(process.argv[2])
)
  throw new Error('Expected isolated loopback test prefix')
const pool = createPool({ connectionString })
setPool(pool)
const api = createProvider({ tablePrefix: process.argv[2] })
const name = 'items-test'
const cases = []
const run = async (op, ...args) => {
  const item = { op, args }
  try {
    item.result = (await api[op](name, ...args)) ?? null
  } catch (e) {
    item.error = e.message
  }
  cases.push(item)
}
try {
  await run('createIndex', { fields: { price: 'number', fruit: 'boolean' } })
  await run('bulkIndex', [])
  await run('bulkIndex', [
    {
      id: 'a',
      document: {
        title: '<Apple> & pear',
        price: 3,
        fruit: true,
        brand: 'Ten',
        tags: ['sweet', 'orchard'],
      },
    },
    {
      id: 'b',
      document: {
        title: 'Pears from the garden',
        price: 2,
        fruit: true,
        brand: 'Ten',
        tags: ['green'],
      },
    },
    { id: 'c', document: { title: 'Apple computer', price: 20, brand: 'Pear', fruit: false } },
    { id: 'd', document: { title: 'Café', price: '2', fruit: 1, brand: null } },
  ])
  for (const q of [
    { text: 'app', highlight: true, facets: ['brand', 'fruit', 'price', 'brand'] },
    { text: 'pear', sort: [{ field: 'price', direction: 'desc' }], perPage: 1, page: 2 },
    { text: 'sweet orch', highlight: true },
    { text: 'cafe' },
    { text: '', sort: [{ field: 'price', direction: 'asc' }] },
    { text: 'ten' },
    { text: '', filters: { fruit: true } },
    { text: ' ', filters: { price: 2 } },
    { text: '', filters: { price: '2' } },
    { text: '', perPage: 0, facets: ['price', 'brand', 'fruit'] },
    { text: '', page: 0 },
    { text: '', perPage: -1 },
  ])
    await run('search', q)
  for (const args of [
    ['app'],
    ['pear', { fields: ['brand', 'title'], limit: 1 }],
    ['apple', { fields: [] }],
    [' '],
    ['p', { limit: 0 }],
  ])
    await run('suggest', ...args)
  await run('index', 'a', { title: 'Orange' })
  await run('getDocument', 'a')
  await run('search', { text: 'app' })
  await run('delete', 'a')
  await run('getDocument', 'a')
  for (const id of ['b', 'c', 'd', 'missing']) await run('delete', id)
  await run('search', { text: '' })
  await run('deleteIndex')
  console.log(JSON.stringify(cases))
} finally {
  await pool.query('DROP TABLE IF EXISTS ' + process.argv[2] + 'schema_meta')
  await pool.end()
}
