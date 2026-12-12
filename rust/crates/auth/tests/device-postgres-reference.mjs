import assert from 'node:assert/strict'
import { once } from 'node:events'

import { setPool, setStore } from '@molecule/api-database'
import { closeDefaultPool, pool, store } from '@molecule/api-database-postgresql'
import { createRequestHandler } from '@molecule/api-resource'
import { createRequestHandlerMap } from '@molecule/api-resource-device'
import { mountDefaultDeviceRoutes } from '@molecule/api-resource-device/mount.js'
import express from 'express'

const [userId, deviceId, routes] = process.argv.slice(2)
const database = new URL(process.env.DATABASE_URL)
assert.match(database.pathname, /^\/rust-legacy-auth-[a-f0-9]{32}$/)
setPool(pool)
setStore(store)

const app = express()
app.set('query parser', 'extended')
app.use((_req, res, next) => {
  res.locals.session = { userId, deviceId }
  next()
})
mountDefaultDeviceRoutes(app, createRequestHandlerMap(createRequestHandler))

const server = app.listen(0, '127.0.0.1')
try {
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  const responses = []
  for (const route of JSON.parse(routes)) {
    const response = await fetch(`${origin}${route}`, { signal: AbortSignal.timeout(3000) })
    assert.equal(response.status, 200)
    responses.push(await response.json())
  }
  process.stdout.write(JSON.stringify(responses))
} finally {
  server.closeAllConnections()
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  )
  await closeDefaultPool()
}
