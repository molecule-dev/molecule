import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

let stage = 'loading the published modules'

async function run() {
  const published = pathToFileURL(process.argv[2])
  const express = createRequire(published)('express')
  const { requestHandlerMap, routes } = await import(published)
  const { setPool, setStore } = await import(new URL('../../api-database/dist/index.js', published))
  const { createPool, createStore } = await import(pathToFileURL(process.argv[3]))
  const connectionString = process.env.MOLECULE_TEST_POSTGRESQL_URL
  assert.ok(new URL(connectionString).pathname.startsWith('/rust-'))
  const pool = createPool({ connectionString })
  const propertyId = `rust-room-type-${randomUUID()}`
  let server
  try {
    stage = 'setting up the room-type schema'
    setPool(pool)
    setStore(createStore(pool))
    await pool.query(await readFile(new URL('../src/__setup__/room-types.sql', published), 'utf8'))
    const app = express()
    app.use(express.json())
    const userId = randomUUID()
    app.use((req, res, next) => {
      const actor = req.get('x-rust-test-actor')
      if (actor) res.locals.session = { userId, isAdmin: actor === 'admin' }
      next()
    })
    for (const { method, path, handler } of routes) {
      app[method](path, requestHandlerMap[handler])
    }
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = `http://127.0.0.1:${server.address().port}/room-types`
    async function call(method, path, input, actor) {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(actor && { 'x-rust-test-actor': actor }),
        },
        ...(input && { body: JSON.stringify(input) }),
        signal: AbortSignal.timeout(3000),
      })
      return {
        status: response.status,
        body: response.status === 204 ? null : await response.json(),
      }
    }
    const input = {
      propertyId,
      name: 'rust room type',
      capacity: 4,
      baseRateCents: 10000,
      currency: 'USD',
      amenities: ['rust-parking', 15, 'rust-wifi'],
      photos: ['https://example.invalid/rust-room.jpg'],
      totalUnits: 5,
    }
    stage = 'checking unauthorized and forbidden creation'
    const anonymous = await call('POST', '', input)
    assert.equal(anonymous.status, 401)
    assert.equal(anonymous.body.errorKey, 'roomType.error.unauthorized')
    const stranger = await call('POST', '', input, 'stranger')
    assert.equal(stranger.status, 403)
    assert.equal(stranger.body.errorKey, 'roomType.error.forbidden')
    for (const [field, value, key] of [
      ['propertyId', '', 'roomType.error.fieldsRequired'],
      ['capacity', 0, 'roomType.error.invalidCapacity'],
      ['baseRateCents', -1, 'roomType.error.invalidRate'],
      ['totalUnits', -1, 'roomType.error.invalidTotalUnits'],
    ]) {
      assert.deepEqual(await call('POST', '', { ...input, [field]: value }, 'admin'), {
        status: 400,
        body: { error: 'Invalid room-type payload', errorKey: key },
      })
    }
    stage = 'creating and reading room-type collections'
    const created = await call('POST', '', input, 'admin')
    stage = `checking the creation status ${created.status}`
    assert.equal(created.status, 201)
    stage = 'checking the normalized create response'
    // PostgreSQL returns JSONB arrays directly. The published formatter expects JSON text.
    assert.deepEqual(created.body.amenities, [])
    assert.deepEqual(created.body.photos, [])
    const id = created.body.id
    const stored = async () => {
      const result = await pool.query(
        'SELECT CAST(amenities AS TEXT) AS amenities, CAST(photos AS TEXT) AS photos FROM room_types WHERE id = $1 AND "propertyId" = $2',
        [id, propertyId],
      )
      return Object.fromEntries(
        Object.entries(result.rows[0]).map(([key, value]) => [key, JSON.parse(value)]),
      )
    }
    stage = 'checking the stored creation payload'
    assert.deepEqual(await stored(), { amenities: input.amenities, photos: input.photos })
    const second = await call('POST', '', { ...input, capacity: 8, active: false }, 'admin')
    assert.equal(second.status, 201)
    assert.deepEqual(await call('GET', `/${second.body.id}`), { status: 200, body: second.body })
    stage = 'checking public filtering and pagination'
    const list = `?propertyId=${propertyId}`
    for (const [suffix, expected] of [
      ['&activeOnly=false&limit=1x&page=2', { data: [created.body], total: 2, page: 2, limit: 1 }],
      ['&activeOnly=&minCapacity=5', { data: [], total: 0, page: 1, limit: 20 }],
      ['&minCapacity=5x', { data: [second.body], total: 1, page: 1, limit: 20 }],
      [
        '&activeOnly=true&activeOnly=true&minCapacity=5&minCapacity=9&page=1&page=2&limit=12&limit=1',
        { data: [second.body], total: 1, page: 1, limit: 12 },
      ],
      ['&limit=0&page=-2', { data: [second.body, created.body], total: 2, page: 1, limit: 20 }],
      ['&limit=999&page=1', { data: [second.body, created.body], total: 2, page: 1, limit: 100 }],
    ]) {
      assert.deepEqual(await call('GET', `${list}${suffix}`), { status: 200, body: expected })
    }
    const repeated = await call('GET', '?propertyId=rust-absent-one&propertyId=rust-absent-two')
    assert.equal(repeated.status, 200)
    assert.ok(repeated.body.total >= 2)
    stage = 'checking rejected price and inventory changes'
    for (const [field, message, key, value] of [
      ['capacity', 'capacity must be a positive number', 'roomType.error.invalidCapacity', 0],
      [
        'baseRateCents',
        'baseRateCents must be a non-negative number',
        'roomType.error.invalidRate',
        -1,
      ],
      [
        'totalUnits',
        'totalUnits must be a non-negative number',
        'roomType.error.invalidTotalUnits',
        -1,
      ],
    ]) {
      assert.deepEqual(await call('PATCH', `/${id}`, { [field]: value }, 'admin'), {
        status: 400,
        body: { error: message, errorKey: key },
      })
    }
    assert.deepEqual(await call('GET', `/${id}`), { status: 200, body: created.body })
    stage = 'updating and reading room-type collections'
    const patch = { amenities: ['rust-sauna', 42], photos: null, propertyId: 'rust-outside' }
    const changed = await call('PATCH', `/${id}`, patch, 'admin')
    assert.equal(changed.status, 200)
    assert.equal(changed.body.propertyId, propertyId)
    assert.deepEqual(changed.body.amenities, [])
    assert.deepEqual(changed.body.photos, [])
    assert.deepEqual(await stored(), { amenities: patch.amenities, photos: null })
    stage = 'reading and deleting the updated room type'
    assert.deepEqual((await call('GET', `/${id}`)).body, changed.body)
    assert.equal((await call('DELETE', `/${id}`, null, 'admin')).status, 204)
    assert.equal((await call('GET', `/${id}`)).status, 404)
  } finally {
    try {
      if (server) {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      }
      await pool.query('DELETE FROM room_types WHERE "propertyId" = $1', [propertyId])
    } finally {
      await pool.end()
    }
  }
}

try {
  await run()
  process.stdout.write('Published PostgreSQL room-type storage, filtering and lifecycle passed\n')
} catch {
  process.stderr.write(`Published PostgreSQL room-type collection contract failed while ${stage}\n`)
  process.exitCode = 1
}
