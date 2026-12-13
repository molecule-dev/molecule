import { setPool, setStore } from '@molecule/api-database'
import { createPool, createStore } from '@molecule/api-database-sqlite'
import { requestHandlerMap as handlers, routes } from '@molecule/api-resource-property'
import express from 'express'
import { once } from 'node:events'
const pool = createPool({ path: ':memory:' })
setPool(pool)
setStore(createStore(pool))
await pool.query(
  'CREATE TABLE IF NOT EXISTS "properties" (\n  "id" UUID PRIMARY KEY NOT NULL,\n  "ownerId" TEXT,\n  "name" VARCHAR(255) NOT NULL,\n  "slug" VARCHAR(255) NOT NULL UNIQUE,\n  "description" TEXT,\n  "type" VARCHAR(20) NOT NULL DEFAULT \'apartment\',\n  "status" VARCHAR(20) NOT NULL DEFAULT \'draft\',\n  "addressLine1" VARCHAR(255) NOT NULL,\n  "addressLine2" VARCHAR(255),\n  "city" VARCHAR(120) NOT NULL,\n  "region" VARCHAR(120),\n  "postalCode" VARCHAR(32),\n  "countryCode" VARCHAR(2) NOT NULL,\n  "latitude" DOUBLE PRECISION CHECK ("latitude" BETWEEN -90 AND 90),\n  "longitude" DOUBLE PRECISION CHECK ("longitude" BETWEEN -180 AND 180),\n  "unitCount" INTEGER NOT NULL DEFAULT 0 CHECK ("unitCount" >= 0),\n  "coverImageUrl" TEXT,\n  "createdAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n  "updatedAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n  "deletedAt" TEXT\n);',
)
await pool.query(
  'CREATE TABLE IF NOT EXISTS "property_units" (\n  "id" UUID PRIMARY KEY NOT NULL,\n  "propertyId" UUID NOT NULL REFERENCES "properties" ("id") ON DELETE CASCADE,\n  "name" VARCHAR(120) NOT NULL,\n  "description" TEXT,\n  "floor" INTEGER,\n  "bedrooms" INTEGER CHECK ("bedrooms" >= 0),\n  "bathrooms" INTEGER CHECK ("bathrooms" >= 0),\n  "maxOccupancy" INTEGER CHECK ("maxOccupancy" >= 0),\n  "areaSquareMetres" DOUBLE PRECISION CHECK ("areaSquareMetres" >= 0),\n  "isAvailable" BOOLEAN NOT NULL DEFAULT TRUE,\n  "createdAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n  "updatedAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP\n);',
)
await pool.query(
  'CREATE TABLE IF NOT EXISTS "property_photos" (\n  "id" UUID PRIMARY KEY NOT NULL,\n  "propertyId" UUID NOT NULL REFERENCES "properties" ("id") ON DELETE CASCADE,\n  "url" TEXT NOT NULL,\n  "caption" TEXT,\n  "position" INTEGER NOT NULL DEFAULT 0,\n  "createdAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP\n);',
)
await pool.query(
  'CREATE TABLE IF NOT EXISTS "property_amenities" (\n  "id" UUID PRIMARY KEY NOT NULL,\n  "propertyId" UUID NOT NULL REFERENCES "properties" ("id") ON DELETE CASCADE,\n  "code" VARCHAR(64) NOT NULL,\n  "label" VARCHAR(160) NOT NULL,\n  "createdAt" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n  UNIQUE ("propertyId", "code")\n);',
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
      'http://127.0.0.1:' + server.address().port + '/properties' + path,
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
  const valid = { name: ' Hôtel ', addressLine1: ' 46 Main ', city: ' Paris ', countryCode: 'fr' }
  await http('POST', '', valid, null)
  for (const input of [
    {},
    { name: 'X' },
    { ...valid, name: '🏠' },
    { ...valid, latitude: 91 },
    { ...valid, longitude: '-1' },
  ])
    await http('POST', '', input)
  const path = '/' + (await http('POST', '', valid)).id
  for (const user of [null, a, b]) {
    await http('GET', path, undefined, user)
    await http('GET', '?status=draft', undefined, user)
    await http('GET', path + '/units', undefined, user)
  }
  await http('DELETE', path, undefined, b)
  await http('PATCH', path, { name: 'no' }, b)
  for (const item of [{ name: '' }, { countryCode: 'bad' }, { latitude: -91 }, { longitude: 183 }])
    await http('PATCH', path, item)
  for (const [part, input] of [
    ['units', { name: ' Suite ', floor: -1, bedrooms: 1, areaSquareMetres: 42.3 }],
    ['amenities', { code: ' WIFI ', label: ' Internet ' }],
    ['photos', { url: ' https://example.com/a.png ', position: 3 }],
  ]) {
    const url = path + '/' + part
    await http('POST', url, input, null)
    await http('POST', url, input, b)
    await http('POST', url, {})
    await http('POST', url, input)
    await http('GET', url, undefined, b)
    await http('GET', url)
  }
  await http('POST', path + '/amenities', { code: 'wifi', label: 'Again' })
  for (const item of [
    { floor: 1.2 },
    { bathrooms: -1 },
    { maxOccupancy: 2147483648 },
    { areaSquareMetres: -2 },
  ])
    await http('POST', path + '/units', { name: 'No', ...item })
  await http('PATCH', path, {
    status: 'active',
    countryCode: 'au',
    name: 'Test',
    ownerId: b,
    unitCount: 44,
  })
  await http('GET', '?city=Paris&type=apartment', undefined, null)
  await http('GET', path, undefined, null)
  for (const sub of ['photos', 'amenities', 'units'])
    await http('GET', path + '/' + sub, undefined, null)
  await http('DELETE', path)
  await http('GET', path)
  await http('GET')
  console.log(JSON.stringify(cases))
} finally {
  server.close()
  await pool.end()
}
