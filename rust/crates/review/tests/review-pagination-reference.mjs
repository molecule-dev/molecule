import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

async function checkPublishedReview() {
  const published = pathToFileURL(process.argv[2])
  const express = createRequire(published)('express')
  const { requestHandlerMap, routes } = await import(published)
  const { setPool, setStore } = await import(new URL('../../api-database/dist/index.js', published))
  const { createPool, createStore } = await import(pathToFileURL(process.argv[3]))
  const connectionString = process.env.MOLECULE_TEST_POSTGRESQL_URL
  assert.ok(new URL(connectionString).pathname.startsWith('/rust-'))
  const pool = createPool({ connectionString })
  const resourceId = `rust-review-${randomUUID()}`
  let server
  try {
    setPool(pool)
    setStore(createStore(pool))
    await pool.query(await readFile(new URL('../src/__setup__/reviews.sql', published), 'utf8'))
    const app = express()
    const users = new Map([
      ['older', randomUUID()],
      ['newer', randomUUID()],
    ])
    app.use(express.json())
    app.use((req, res, next) => {
      const actor = users.get(req.get('x-rust-test-actor'))
      if (actor) res.locals.session = { userId: actor }
      next()
    })
    for (const { method, path, handler } of routes) {
      app[method](path, requestHandlerMap[handler])
    }
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = `http://127.0.0.1:${server.address().port}/rust-product/${resourceId}/reviews`
    async function call(query = '', { actor, input } = {}) {
      const options = input ? { method: 'POST', body: JSON.stringify(input) } : {}
      const response = await fetch(`${base}${query}`, {
        ...options,
        headers: {
          'content-type': 'application/json',
          ...(actor && { 'x-rust-test-actor': actor }),
        },
        signal: AbortSignal.timeout(2500),
      })
      return { status: response.status, body: await response.json() }
    }
    for (const [actor, rating, createdAt] of [
      ['older', 5, '2026-06-01T10:00:00Z'],
      ['newer', 2, '2026-06-01T10:00:01Z'],
    ]) {
      const response = await call('', {
        actor,
        input: { rating, title: `${actor} rust review`, body: 'rust review text' },
      })
      assert.equal(response.status, 201)
      assert.equal(response.body.userId, users.get(actor))
      await pool.query(
        'UPDATE reviews SET "createdAt" = $1 WHERE "id" = $2 AND "resourceId" = $3',
        [createdAt, response.body.id, resourceId],
      )
    }
    for (const [query, ratings, limit, offset] of [
      ['', [2, 5], 20, 0],
      ['?limit=0&offset=-7rest', [2, 5], 20, -7],
      ['?limit=1&limit=2&offset=1&offset=-7', [5], 1, 1],
      ['?limit=15.5&sortBy=rating&sortDirection=desc', [5, 2], 15, 0],
      ['?limit=900&sortBy=rating&sortBy=helpful', [2, 5], 500, 0],
      ['?limit=%EF%BB%BF1&offset=%C2%851', [2], 1, 0],
    ]) {
      const { status, body } = await call(query)
      assert.equal(status, 200)
      assert.deepEqual(
        { ...body, data: body.data.map((review) => review.rating) },
        {
          data: ratings,
          total: 2,
          limit,
          offset,
        },
      )
    }
    const invalid = await call('', {
      actor: 'newer',
      input: { rating: 2.5, title: '雪'.repeat(201), body: 'rust review text' },
    })
    assert.deepEqual(invalid, {
      status: 400,
      body: {
        error:
          'rating: Invalid input: expected int, received number, title: Too big: expected string to have <=200 characters',
        errorKey: 'review.error.validationFailed',
      },
    })
  } finally {
    try {
      if (server) {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      }
      await pool.query('DELETE FROM reviews WHERE "resourceId" = $1', [resourceId])
    } finally {
      await pool.end()
    }
  }
}

try {
  await checkPublishedReview()
  process.stdout.write('Published PostgreSQL review pagination and validation passed\n')
} catch {
  process.stderr.write('Published PostgreSQL review pagination and validation failed\n')
  process.exitCode = 1
}
