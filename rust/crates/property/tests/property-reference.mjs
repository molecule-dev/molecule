import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

async function verify() {
  const entry = pathToFileURL(process.argv[2])
  const { routes, requestHandlerMap } = await import(entry)
  const express = createRequire(entry)('express')
  const { createPool, createStore } = await import(pathToFileURL(process.argv[3]))
  const { setPool, setStore } = await import(new URL('../../api-database/dist/index.js', entry))
  const endpoint = new URL(process.env.MOLECULE_TEST_POSTGRESQL_URL)
  assert.ok(endpoint.pathname.startsWith('/rust-'))
  const schema = `rust-property-${randomUUID()}`
  const fixture = `rust-property-${randomUUID()}`
  const actors = { owner: randomUUID(), other: randomUUID() }
  const admin = createPool({ connectionString: endpoint.href })
  let pool, server
  let ownsSchema = false
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`)
    ownsSchema = true
    endpoint.searchParams.set('options', `-c search_path="${schema}"`)
    pool = createPool({ connectionString: endpoint.href })
    setPool(pool)
    setStore(createStore(pool))
    await pool.query(await readFile(new URL('../src/__setup__/properties.sql', entry), 'utf8'))
    const app = express()
    app.use(express.json())
    app.use((req, res, next) => {
      const actor = actors[req.header('x-rust-property-actor')]
      if (actor) res.locals.session = { userId: actor }
      next()
    })
    for (const route of routes) app[route.method](route.path, requestHandlerMap[route.handler])
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = `http://127.0.0.1:${server.address().port}`
    async function call(path, method = 'GET', actor = 'anonymous', body) {
      const response = await fetch(`${origin}${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-rust-property-actor': actor },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(3000),
      })
      return {
        status: response.status,
        body: response.status === 204 ? null : await response.json(),
      }
    }
    function error(response, status, key) {
      assert.equal(response.status, status)
      assert.equal(response.body.errorKey, key)
    }

    const root = '/properties'
    const input = {
      name: fixture,
      addressLine1: ' 42 Rust Lane ',
      city: fixture,
      countryCode: ' ee ',
      ownerId: actors.other,
    }
    error(await call(root, 'POST', 'anonymous', input), 401, 'property.error.unauthorized')
    error(await call(root, 'POST', 'owner', { name: '  ' }), 400, 'property.error.nameRequired')
    error(
      await call(root, 'POST', 'owner', { name: fixture }),
      400,
      'property.error.addressRequired',
    )
    const first = await call(root, 'POST', 'owner', input)
    const other = await call(root, 'POST', 'other', input)
    assert.equal(first.status, 201)
    assert.equal(other.status, 201)
    assert.equal(first.body.ownerId, actors.owner)
    assert.equal(first.body.slug, fixture)
    assert.equal(other.body.slug, `${fixture}-2`)
    assert.equal(first.body.status, 'draft')
    assert.equal(first.body.type, 'apartment')
    assert.equal(first.body.addressLine1, '42 Rust Lane')
    assert.equal(first.body.countryCode, 'EE')
    const id = first.body.id
    const property = `${root}/${id}`
    const units = `${property}/units`
    const photos = `${property}/photos`
    const amenities = `${property}/amenities`
    for (const path of [property, units, photos, amenities]) {
      error(await call(path), 404, 'property.error.notFound')
      error(await call(path, 'GET', 'other'), 404, 'property.error.notFound')
      assert.equal((await call(path, 'GET', 'owner')).status, 200)
    }
    const drafts = `${root}?status=draft&city=${fixture}&page=1&perPage=100`
    assert.deepEqual((await call(drafts)).body.data, [])
    assert.deepEqual((await call(drafts, 'GET', 'owner')).body.data, [first.body])
    assert.deepEqual((await call(drafts, 'GET', 'other')).body.data, [other.body])
    error(
      await call(property, 'PATCH', 'other', { status: 'active' }),
      403,
      'property.error.forbidden',
    )
    error(await call(property, 'DELETE', 'other'), 403, 'property.error.forbidden')
    for (const [path, key] of [
      [units, 'property.error.unitNameRequired'],
      [photos, 'property.error.photoUrlRequired'],
      [amenities, 'property.error.amenityFieldsRequired'],
    ]) {
      error(await call(path, 'POST', 'other', {}), 403, 'property.error.forbidden')
      error(await call(path, 'POST', 'owner', {}), 400, key)
    }

    const unitOne = await call(units, 'POST', 'owner', {
      name: ' rust-unit-one ',
      bedrooms: 1,
      floor: -1,
    })
    const unitTwo = await call(units, 'POST', 'owner', {
      name: 'rust-unit-two',
      areaSquareMetres: 60.5,
      isAvailable: false,
    })
    assert.equal(unitOne.status, 201)
    assert.equal(unitTwo.status, 201)
    assert.deepEqual(
      [
        unitOne.body.name,
        unitOne.body.isAvailable,
        unitTwo.body.isAvailable,
        unitTwo.body.areaSquareMetres,
      ],
      ['rust-unit-one', true, false, 60.5],
    )
    const amenity = await call(amenities, 'POST', 'owner', {
      code: ' Rust-WiFi ',
      label: 'Rust WiFi',
    })
    assert.equal(amenity.status, 201)
    assert.equal(amenity.body.code, 'rust-wifi')
    error(
      await call(amenities, 'POST', 'owner', { code: 'rust-wifi', label: 'Rust wireless' }),
      409,
      'property.error.amenityExists',
    )
    for (const [position, caption] of [
      [5, 'rust-later'],
      [0, 'rust-first'],
    ]) {
      assert.equal(
        (
          await call(photos, 'POST', 'owner', {
            url: `https://example.invalid/${caption}.jpg`,
            position,
            caption,
          })
        ).status,
        201,
      )
    }
    const published = await call(property, 'PATCH', 'owner', {
      status: 'active',
      countryCode: 'fr',
      type: 'hotel',
      ownerId: actors.other,
      unitCount: 99,
    })
    assert.equal(published.status, 200)
    assert.deepEqual(
      [
        published.body.countryCode,
        published.body.type,
        published.body.ownerId,
        published.body.unitCount,
      ],
      ['FR', 'hotel', actors.owner, 2],
    )
    assert.deepEqual(await call(property), published)
    assert.equal((await call(units)).body.length, 2)
    assert.equal((await call(amenities)).body[0].code, 'rust-wifi')
    assert.deepEqual(
      (await call(photos)).body.map((photo) => photo.caption),
      ['rust-first', 'rust-later'],
    )
    const listed = await call(`${root}?city=${fixture}&page=1row&page=5&perPage=1row&perPage=100`)
    assert.deepEqual(listed, { status: 200, body: { data: [published.body], page: 1, perPage: 1 } })
    assert.equal((await call(property, 'DELETE', 'owner')).status, 204)
    for (const path of [property, units, photos, amenities]) {
      error(await call(path, 'GET', 'owner'), 404, 'property.error.notFound')
    }
    const deleted = await pool.query('SELECT "deletedAt" FROM properties WHERE id = $1', [id])
    assert.ok(deleted.rows[0].deletedAt)
  } finally {
    try {
      if (server) {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      }
      await pool?.end()
    } finally {
      try {
        if (ownsSchema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`)
      } finally {
        await admin.end()
      }
    }
  }
}

try {
  await verify()
  process.stdout.write('Published property lifecycle, visibility, and collections passed\n')
} catch {
  process.stderr.write('Published property lifecycle or access contract failed\n')
  process.exitCode = 1
}
