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
  const schema = `rust-inventory-${randomUUID()}`
  const product = `rust-stock-${randomUUID()}`
  const actor = randomUUID()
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
    await pool.query(await readFile(new URL('../src/__setup__/inventory.sql', entry), 'utf8'))
    await pool.query(
      `INSERT INTO inventory_stock ("productId", "variantId", total)
       VALUES ($1, NULL, 7), ($1, 'rust-blue', 2)`,
      [product],
    )
    await pool.query(
      `INSERT INTO inventory_movements ("productId", "type", "quantity", "createdAt")
       SELECT $1, 'adjustment', n, now() - n * interval '1 second' FROM generate_series(1, 6) AS n`,
      [product],
    )
    const app = express()
    app.use((req, res, next) => {
      if (req.header('x-rust-inventory-fixture') === 'rust-authenticated') {
        res.locals.session = { userId: actor }
      }
      next()
    })
    for (const route of routes) app[route.method](route.path, requestHandlerMap[route.handler])
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = `http://127.0.0.1:${server.address().port}`
    async function read(path, authenticated = true) {
      const response = await fetch(`${origin}${path}`, {
        headers: authenticated ? { 'x-rust-inventory-fixture': 'rust-authenticated' } : {},
        signal: AbortSignal.timeout(3000),
      })
      return { status: response.status, body: await response.json() }
    }
    const movements = `/inventory/${product}/movements`
    assert.equal((await read(movements, false)).status, 401)
    assert.equal((await read('/inventory/alerts', false)).status, 401)
    for (const [query, page, limit, count] of [
      ['page=2e0&limit=0x2', 2, 2, 2],
      ['page=0&limit=2rows', 1, 20, 6],
      ['page=2&page=3&limit=1&limit=2', 1, 20, 6],
    ]) {
      const { status, body } = await read(`${movements}?${query}`)
      assert.equal(status, 200)
      assert.deepEqual(
        [body.page, body.limit, body.total, body.data.length],
        [page, limit, 6, count],
      )
    }
    for (const [query, count] of [
      ['threshold=2', 1],
      ['threshold=0x2', 1],
      ['threshold=', 2],
      ['threshold=%EF%BB%BF', 0],
      ['threshold=Infinity', 2],
      ['threshold=2&threshold=7', 0],
    ]) {
      const { status, body } = await read(`/inventory/alerts?${query}`)
      assert.equal(status, 200)
      assert.equal(body.length, count)
      if (count === 1) {
        assert.deepEqual(body[0], {
          productId: product,
          variantId: 'rust-blue',
          available: 2,
          threshold: 10,
        })
      }
    }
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
  process.stdout.write('Published inventory movement pagination and alert thresholds passed\n')
} catch {
  process.stderr.write('Published inventory query contract failed\n')
  process.exitCode = 1
}
