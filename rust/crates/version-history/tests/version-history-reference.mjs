import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'

import { setPool, setStore } from '@molecule/api-database'
import { createPool, createStore } from '@molecule/api-database-postgresql'
import {
  deleteVersionsForResource,
  registerOwnershipResolver,
  requestHandlerMap,
  routes,
} from '@molecule/api-resource-version-history'
import express from 'express'

const endpoint = process.env.MOLECULE_TEST_POSTGRESQL_URL
assert.ok(endpoint && new URL(endpoint).pathname.startsWith('/rust-'), 'Use an isolated database')
const pool = createPool({ connectionString: endpoint, max: 3 })
setPool(pool)
setStore(createStore(pool))

const owner = randomUUID()
const other = randomUUID()
const document = `rust-document-${randomUUID()}`
const path = `/document/${document}/versions`
let listener
let schemaReady = false
try {
  const root = new URL('../', import.meta.resolve('@molecule/api-resource-version-history'))
  const sql = await readFile(new URL('src/__setup__/versions.sql', root), 'utf8')
  await pool.query(sql)
  schemaReady = true

  registerOwnershipResolver('document', ({ resourceId, userId }) => {
    return resourceId === document && userId === owner
  })
  const app = express()
  app.use(express.json())
  app.use((request, response, next) => {
    const userId = request.get('x-rust-version-fixture-actor')
    if (userId === owner || userId === other) response.locals.session = { userId }
    next()
  })
  for (const { method, path: routePath, handler } of routes) {
    app[method](routePath, requestHandlerMap[handler])
  }
  listener = app.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const base = `http://127.0.0.1:${listener.address().port}`

  async function call(route, userId, snapshot) {
    const headers = new Headers({ 'x-rust-version-fixture-actor': userId })
    if (snapshot) headers.set('content-type', 'application/json')
    const response = await fetch(base + route, {
      method: snapshot ? 'POST' : 'GET',
      headers,
      body: snapshot && JSON.stringify({ snapshot }),
      signal: AbortSignal.timeout(3_000),
    })
    return [response.status, await response.json()]
  }

  const [created, first] = await call(path, owner, { title: 'rust-first' })
  assert.equal(created, 201)
  assert.equal((await call(path, owner, { title: 'rust-second' }))[0], 201)
  for (const selector of ['1', '01draft', '1.99', '%EF%BB%BF%2B1draft']) {
    assert.deepEqual(await call(`${path}/${selector}`, owner), [200, first])
  }
  const [invalid, error] = await call(`${path}/0`, owner)
  assert.equal(invalid, 400)
  assert.equal(error.errorKey, 'versionHistory.error.invalidVersion')
  const [denied, deniedError] = await call(`${path}/2draft`, other)
  assert.equal(denied, 404)
  assert.equal(deniedError.errorKey, 'versionHistory.error.notFound')
  assert.deepEqual(
    await call(`${path}?limit=1draft&limit=2&offset=%EF%BB%BF1draft&offset=0`, owner),
    [200, { data: [first], total: 2, limit: 1, offset: 1 }],
  )
} finally {
  listener?.closeAllConnections()
  listener?.close()
  try {
    if (schemaReady) await deleteVersionsForResource('document', document)
  } finally {
    await pool.end()
  }
}
