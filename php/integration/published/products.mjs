import { setPool, setStore } from '@molecule/api-database'
import { createPool, createStore } from '@molecule/api-database-sqlite'
import { requestHandlerMap as handlers, routes } from '@molecule/api-resource-product'
import express from 'express'
import { once } from 'node:events'
const pool = createPool({ path: ':memory:' })
setPool(pool)
setStore(createStore(pool))
await pool.query(
  'CREATE TABLE products(id TEXT PRIMARY KEY,name TEXT NOT NULL,slug TEXT UNIQUE,description TEXT,price INTEGER,currency TEXT,status TEXT,imageUrl TEXT,sku TEXT,inventory INTEGER,createdAt TEXT DEFAULT CURRENT_TIMESTAMP,updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,deletedAt TEXT)',
)
await pool.query(
  'CREATE TABLE product_variants(id TEXT PRIMARY KEY,productId TEXT,name TEXT,sku TEXT,price INTEGER CHECK(price>=0),inventory INTEGER CHECK(inventory>=0),createdAt TEXT DEFAULT CURRENT_TIMESTAMP,updatedAt TEXT DEFAULT CURRENT_TIMESTAMP)',
)
const app = express()
app.use(express.json())
app.use((req, res, next) => {
  if (req.headers.user)
    res.locals.session = {
      userId: req.headers.user,
      role: req.headers.user === a ? 'admin' : 'user',
    }
  next()
})
for (const r of routes) app[r.method](r.path, handlers[r.handler])
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
const a = '11111111-1234-4234-8234-111111111111',
  b = '22222222-1234-4234-8234-222222222222'
const cases = []
try {
  const http = async (method, path = '', body = undefined, user = a) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/products' + path, {
      method,
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(user ? { user } : {}) },
    })
    const result = response.status === 204 ? null : await response.json()
    cases.push({ method, path, body, user, status: response.status, result })
    return result
  }
  const valid = { name: ' Caffè ', price: 250, inventory: 5 }
  await http('POST', '', valid, null)
  await http('POST', '', { ...valid, isAdmin: true }, b)
  for (const input of [
    {},
    { name: '     ' },
    { name: '🚀', price: 0 },
    { name: 'item' },
    ...[-1, 0.5, '4', 9007199254740992].map((price) => ({ ...valid, price })),
    ...[-1, 2147483648, 2.3].map((inventory) => ({ ...valid, inventory })),
  ])
    await http('POST', '', input)
  const path = '/' + (await http('POST', '', valid)).id
  await http('GET', path, undefined, null)
  await http('GET', '?page=0&perPage=101', undefined, null)
  await http('GET', '?status=active')
  await http('PATCH', path, { price: 1 }, b)
  for (const input of [
    { name: ' ' },
    { price: -1 },
    { price: null },
    { inventory: 2147483648 },
    {
      name: ' Coffee ',
      price: 300,
      inventory: null,
      status: 'active',
      slug: 'ignored',
      sku: 'B',
      description: 'Fresh',
    },
  ])
    await http('PATCH', path, input)
  await http('GET', '?status=active&perPage=1')
  const variants = path + '/variants'
  await http('POST', variants, { name: 'Black' }, b)
  await http('POST', variants, {})
  await http('POST', variants, { name: ' Black ', sku: 'B1', price: 100, inventory: 3 })
  await http('GET', variants, undefined, null)
  await http('DELETE', path, undefined, b)
  await http('DELETE', path)
  await http('GET', path)
  await http('GET', variants)
  await http('POST', variants, { name: 'Late' })
  await http('GET')
  await http('DELETE', path)
  await http('POST', '', valid)
  console.log(JSON.stringify(cases))
} finally {
  server.close()
  await pool.end()
}
