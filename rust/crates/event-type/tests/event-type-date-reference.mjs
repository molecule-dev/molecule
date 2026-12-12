import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

async function checkAvailability() {
  const published = pathToFileURL(process.argv[2])
  const express = createRequire(published)('express')
  const { createEventTypeRouter } = await import(published)
  const { setPool, setStore } = await import(new URL('../../api-database/dist/index.js', published))
  const { createPool, createStore } = await import(pathToFileURL(process.argv[3]))
  const connectionString = process.env.MOLECULE_TEST_POSTGRESQL_URL
  assert.ok(new URL(connectionString).pathname.startsWith('/rust-'))
  const pool = createPool({ connectionString })
  const owner = randomUUID()
  const slug = `rust-event-date-${randomUUID()}`
  let server
  let schemaReady = false
  try {
    setPool(pool)
    setStore(createStore(pool))
    await pool.query(await readFile(new URL('../src/__setup__/event_types.sql', published), 'utf8'))
    schemaReady = true
    await pool.query('INSERT INTO event_types (owner_id, name, slug) VALUES ($1, $2, $2)', [
      owner,
      slug,
    ])
    await pool.query(
      'INSERT INTO availability_rules (user_id, day_of_week, start_minute, end_minute) VALUES ($1, 3, 540, 570)',
      [owner],
    )
    const app = express()
    app.use('/event-types', createEventTypeRouter())
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = `http://127.0.0.1:${server.address().port}/event-types/by-slug/${slug}/availability`
    async function read(date) {
      const response = await fetch(`${base}?date=${date}`, { signal: AbortSignal.timeout(3000) })
      return { status: response.status, body: await response.json() }
    }

    const expected = {
      status: 200,
      body: {
        duration_minutes: 30,
        slots: [
          { start: '2026-07-01T09:00:00.000Z', end: '2026-07-01T09:30:00.000Z', available: true },
        ],
      },
    }
    assert.deepEqual(await read('2026-06-31'), expected)
    assert.deepEqual(await read('2026-07-01'), expected)
    for (const date of ['2026-06-00', '2026-06-32', '2026-13-01']) {
      assert.deepEqual(await read(date), { status: 200, body: { slots: [], duration_minutes: 30 } })
    }
    assert.deepEqual(await read('2026-06-3a'), {
      status: 400,
      body: {
        error: 'Validation failed',
        errors: [{ field: 'date', code: 'invalid_format', message: 'date must be YYYY-MM-DD' }],
      },
    })
  } finally {
    try {
      if (server) {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      }
      if (schemaReady) {
        await pool.query('DELETE FROM availability_rules WHERE user_id = $1', [owner])
        await pool.query('DELETE FROM event_types WHERE slug = $1', [slug])
      }
    } finally {
      await pool.end()
    }
  }
}

try {
  await checkAvailability()
  process.stdout.write('Published event availability dates passed\n')
} catch {
  process.stderr.write('Published event availability date verification failed\n')
  process.exitCode = 1
}
