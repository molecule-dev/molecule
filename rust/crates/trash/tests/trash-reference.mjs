import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'

import { setPool, setStore } from '@molecule/api-database'
import { createPool, createStore } from '@molecule/api-database-postgresql'
import { setLogger } from '@molecule/api-logger'
import {
  deleteTrashForResource,
  registerRestoreCallback,
  requestHandlerMap,
  routes,
  trashAdmin,
} from '@molecule/api-trash'
import express from 'express'

const endpoint = process.env.MOLECULE_TEST_POSTGRESQL_URL
assert.ok(endpoint && new URL(endpoint).pathname.startsWith('/rust-'), 'Use an isolated database')
const pool = createPool({ connectionString: endpoint, max: 3 })
setPool(pool)
setStore(createStore(pool))
const databaseCodes = []
setLogger({
  debug() {},
  info() {},
  warn() {},
  error(_message, fields) {
    const code = fields?.error?.code
    if (typeof code === 'string' && /^[A-Z0-9]{5}$/.test(code)) databaseCodes.push(code)
  },
})

const owner = randomUUID()
const another = randomUUID()
const administrator = randomUUID()
const document = `rust-trash-${randomUUID()}`
const note = `rust-trash-${randomUUID()}`
const documentRoute = `/document/${document}/trash`
let server
let schemaReady = false

try {
  const root = new URL('../', import.meta.resolve('@molecule/api-trash'))
  await pool.query(await readFile(new URL('src/__setup__/trashedItems.sql', root), 'utf8'))
  schemaReady = true

  const app = express()
  app.use(express.json())
  app.use((request, response, next) => {
    const actor = request.get('x-rust-trash-fixture-actor')
    if (actor === owner || actor === another || actor === administrator) {
      response.locals.session = {
        userId: actor,
        ...(actor === administrator ? { permissions: ['trash:manage'] } : {}),
      }
    }
    next()
  })
  for (const { method, path, handler } of routes) {
    app[method](path, requestHandlerMap[handler])
    app[method](`/opt-in${path}`, trashAdmin(), requestHandlerMap[handler])
  }
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')

  async function call(path, actor, method = 'GET', body) {
    const headers = { 'content-type': 'application/json' }
    if (actor) headers['x-rust-trash-fixture-actor'] = actor
    const reply = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers,
      body: typeof body === 'string' ? body : body && JSON.stringify(body),
      signal: AbortSignal.timeout(3_000),
    })
    return [reply.status, await reply.json()]
  }

  assert.deepEqual(await call(documentRoute, owner, 'POST', { reason: 7, ttlMs: 0 }), [
    400,
    {
      error:
        'snapshot: Invalid input, reason: Invalid input: expected string, received number, ttlMs: Too small: expected number to be >0',
      errorKey: 'trash.error.validationFailed',
    },
  ])
  assert.deepEqual(await call(documentRoute, owner, 'POST', { snapshot: {}, ttlMs: 1.25 }), [
    400,
    {
      error: 'ttlMs: Invalid input: expected int, received number',
      errorKey: 'trash.error.validationFailed',
    },
  ])
  assert.deepEqual(await call(documentRoute, owner, 'POST', { snapshot: {}, ttlMs: 1e16 }), [
    400,
    {
      error: 'ttlMs: Too big: expected int to be <=9007199254740991',
      errorKey: 'trash.error.validationFailed',
    },
  ])
  const [created, item] = await call(documentRoute, owner, 'POST', {
    snapshot: { title: 'rust snapshot' },
    userId: another,
    reason: 'rust deletion',
  })
  assert.equal(created, 201, 'the document snapshot should be created')
  assert.equal(item.userId, owner)
  const [nullStatus, nullError] = await call(`/note/${note}/trash`, owner, 'POST', {
    snapshot: null,
  })
  assert.equal(nullStatus, 500)
  assert.equal(nullError.errorKey, 'trash.error.trashFailed')
  const beforeRetention = Date.now()
  const [createdNote, otherKind] = await call(
    `/note/${note}/trash`,
    owner,
    'POST',
    '{"snapshot":{"title":"rust note"},"ttlMs":30000.0}',
  )
  assert.equal(createdNote, 201, 'the note snapshot should be created')
  assert.equal(otherKind.snapshot.title, 'rust note')
  const expiration = Date.parse(otherKind.expiresAt)
  assert.ok(expiration >= beforeRetention + 30_000 && expiration <= Date.now() + 30_000)

  assert.deepEqual(await call('/trash/count?userId=rust-malformed', owner), [200, { total: 2 }])
  assert.deepEqual(await call('/trash/count?resourceType=document&resourceType=note', owner), [
    200,
    { total: 2 },
  ])
  assert.deepEqual(
    await call('/trash?limit=1draft&limit=2&offset=%EF%BB%BF1draft&offset=0', owner),
    [
      200,
      {
        data: [item],
        total: 2,
        limit: 1,
        offset: 1,
      },
    ],
  )
  const [, bounded] = await call('/trash?limit=99999999', owner)
  assert.equal(bounded.limit, 500)
  const read = `/trash/${item.id}`
  assert.equal((await call(read, null))[0], 401)
  assert.equal((await call(read, another))[0], 404)
  assert.equal((await call(read, administrator))[0], 404)
  assert.deepEqual(await call(`/opt-in${read}`, administrator), [200, item])
  assert.deepEqual(await call(`/opt-in${read}`, another), await call(read, another))
  assert.equal(
    (await call(`/opt-in/trash/count?userId=rust-malformed`, administrator))[1].errorKey,
    'trash.error.countFailed',
  )

  assert.equal(
    (await call(`${read}/restore`, owner, 'POST'))[1].errorKey,
    'trash.error.noRestoreHandler',
  )
  registerRestoreCallback('document', async (snapshot, row) => {
    assert.equal(row.resourceId, document)
    assert.equal(snapshot.title, 'rust snapshot')
  })
  const [restored, record] = await call(`${read}/restore`, owner, 'POST')
  assert.equal(restored, 200)
  assert.equal(record.restoredBy, owner)
  assert.ok(record.restoredAt)
  assert.equal(
    (await call(`${read}/restore`, owner, 'POST'))[1].errorKey,
    'trash.error.alreadyResolved',
  )
  assert.deepEqual(await call('/trash/count?includeInactive=1&includeInactive=true', owner), [
    200,
    { total: 1 },
  ])
  assert.deepEqual(await call('/trash/count?includeInactive=1', owner), [200, { total: 2 }])
  assert.equal((await call(`/trash/${otherKind.id}/purge`, owner, 'POST'))[0], 200)
  process.stdout.write('Published trash ownership, query, validation, restore and purge passed\n')
} catch (error) {
  process.stderr.write(
    error instanceof assert.AssertionError
      ? `${error.message}\n`
      : 'Published trash contract failed\n',
  )
  if (databaseCodes.length) process.stderr.write(`SQLSTATE ${databaseCodes.join(', ')}\n`)
  process.exitCode = 1
} finally {
  server?.closeAllConnections()
  server?.close()
  try {
    if (schemaReady) {
      await deleteTrashForResource('document', document)
      await deleteTrashForResource('note', note)
    }
  } finally {
    await pool.end()
  }
}
