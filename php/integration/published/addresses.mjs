import { setPool, setStore } from '@molecule/api-database'
import { createPool, createStore } from '@molecule/api-database-sqlite'
import { requestHandlerMap as handlers, routes } from '@molecule/api-resource-address'
import express from 'express'
import { once } from 'node:events'
const pool = createPool({ path: ':memory:' })
setPool(pool)
setStore(createStore(pool))
await pool.query(
  'CREATE TABLE IF NOT EXISTS "addresses" (\n  "id" UUID PRIMARY KEY NOT NULL,\n  "userId" UUID NOT NULL,\n  "label" VARCHAR(100),\n  "recipientName" VARCHAR(255) NOT NULL,\n  "line1" VARCHAR(255) NOT NULL,\n  "line2" VARCHAR(255),\n  "city" VARCHAR(255) NOT NULL,\n  "region" VARCHAR(255),\n  "postalCode" VARCHAR(32) NOT NULL,\n  "countryIso" CHAR(2) NOT NULL,\n  "phone" VARCHAR(64),\n  "isDefaultShipping" BOOLEAN NOT NULL DEFAULT FALSE,\n  "isDefaultBilling" BOOLEAN NOT NULL DEFAULT FALSE,\n  "createdAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n  "updatedAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP\n);',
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
    const response = await fetch(
      'http://127.0.0.1:' + server.address().port + '/addresses' + path,
      {
        method,
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', ...(user ? { user } : {}) },
      },
    )
    const result = response.status === 204 ? null : await response.json()
    cases.push({ method, path, body, user, status: response.status, result })
    return result
  }
  const valid = {
    recipientName: ' Example ',
    line1: '1 Square',
    city: 'München',
    countryIso: 'de',
    postalCode: '12345',
    isDefaultShipping: true,
    isDefaultBilling: true,
    userId: b,
  }
  await http('POST', '', valid, null)
  for (const input of [
    {},
    { ...valid, countryIso: 'usa' },
    { ...valid, countryIso: '!3', phone: '', line2: null, isDefaultShipping: 1 },
    { ...valid, label: '💚'.repeat(51), city: false },
    { ...valid, label: '💚'.repeat(101) },
    { ...valid, label: 'á'.repeat(51) },
  ])
    await http('POST', '', input)
  const path = '/' + (await http('POST', '', valid)).id
  for (const user of [null, a, b]) {
    await http('GET', path, undefined, user)
    await http('GET', '', undefined, user)
  }
  await http('DELETE', path, undefined, b)
  await http('PATCH', path, { line1: 'no' }, b)
  await http('POST', path + '/default', { kind: 'shipping' }, b)
  await http('PATCH', path, { line2: null, countryIso: '1' })
  await http('PATCH', path, { countryIso: 'at', phone: '123', label: 'Home', userId: b })
  const other =
    '/' + (await http('POST', '', { ...valid, isDefaultBilling: false, label: 'Work' })).id
  await http('GET')
  for (const kind of ['other', 'billing', 'shipping']) {
    await http('POST', path + '/default', { kind })
    await http('GET')
  }
  await http('PATCH', other, { isDefaultBilling: true })
  await http('GET')
  await http('DELETE', path)
  await http('GET', path)
  await http('GET')
  console.log(JSON.stringify(cases))
} finally {
  server.close()
  await pool.end()
}
