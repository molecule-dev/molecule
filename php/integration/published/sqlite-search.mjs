import { setPool } from '@molecule/api-database'
import { createPool } from '@molecule/api-database-sqlite'
import { createProvider } from '@molecule/api-search-sqlite'
const pool = createPool({ path: ':memory:' })
setPool(pool)
const api = createProvider()
const name = '商店 📚" ; --'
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
  await run('createIndex', { searchableFields: ['title', 'tags'] })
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
    { id: 'bad', document: ['invalid'] },
  ])
  for (const q of [
    { text: 'app', highlight: true, facets: ['brand', 'fruit', 'price', 'brand'] },
    { text: 'pear', sort: [{ field: 'price', direction: 'desc' }], perPage: 1, page: 2 },
    { text: 'sweet orch', highlight: true },
    { text: 'cafe' },
    { text: '!!!' },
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
    ['p', { limit: -1 }],
  ])
    await run('suggest', ...args)
  await run('index', 'a', { title: 'Orange' })
  await run('getDocument', 'a')
  await run('search', { text: 'app' })
  await run('delete', 'a')
  await run('getDocument', 'a')
  await run('bulkDelete', ['b', 'c', 'd', 'missing'])
  await run('search', { text: '' })
  await run('deleteIndex')
  console.log(JSON.stringify(cases))
} finally {
  await pool.end()
}
