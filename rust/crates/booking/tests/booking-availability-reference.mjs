import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

async function compareAvailability() {
  const published = pathToFileURL(process.argv[2])
  const express = createRequire(published)('express')
  const { checkAvailability } = await import(published)
  const { setPool, setStore } = await import(
    new URL('../../api-database/dist/index.js', published)
  )
  const { createPool, createStore } = await import(
    pathToFileURL(process.argv[3])
  )
  const connectionString = process.env.MOLECULE_TEST_POSTGRESQL_URL
  assert.ok(new URL(connectionString).pathname.startsWith('/rust-'))
  const pool = createPool({ connectionString })
  let server
  try {
    setPool(pool)
    setStore(createStore(pool))
    await pool.query(
      await readFile(
        new URL('../src/__setup__/bookings.sql', published),
        'utf8',
      ),
    )
    const app = express()
    const owner = randomUUID()
    app.get('/bookings/availability/:resourceType/:resourceId', (req, res) => {
      res.locals.session = { userId: owner }
      return checkAvailability(req, res)
    })
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = `http://127.0.0.1:${server.address().port}/bookings/availability/rust-room/rust-${randomUUID()}`
    async function get(query) {
      const response = await fetch(`${base}?${query}`, {
        signal: AbortSignal.timeout(3000),
      })
      return { status: response.status, body: await response.json() }
    }
    for (const [duration, end] of [
      ['%2015.9%20minutes', '08:15'],
      ['%2B45rest', '08:45'],
      ['-15', '09:00'],
      ['unparseable', '09:00'],
      ['0x10', '09:00'],
    ]) {
      const response = await get(`date=2026-06-01&duration=${duration}`)
      assert.equal(response.status, 200)
      const slots = response.body
      assert.equal(slots.length, 12)
      assert.deepEqual(slots[0], {
        startTime: '2026-06-01T08:00:00.000Z',
        endTime: `2026-06-01T${end}:00.000Z`,
        available: true,
      })
    }
    const july = await get('date=2026-07-01')
    assert.equal(july.status, 200)
    assert.equal(july.body[0].startTime, '2026-07-01T08:00:00.000Z')
    assert.deepEqual(await get('date=2026-06-31'), july)
    for (const invalid of ['2026-06-00', '2026-06-32', '2026-13-01']) {
      assert.deepEqual(await get(`date=${invalid}`), {
        status: 500,
        body: {
          error: 'Failed to check availability',
          errorKey: 'booking.error.availabilityFailed',
        },
      })
    }
  } finally {
    try {
      if (server) {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      }
    } finally {
      await pool.end()
    }
  }
}

try {
  await compareAvailability()
  process.stdout.write('Published booking availability durations passed\n')
} catch {
  process.stderr.write(
    'Published booking availability duration verification failed\n',
  )
  process.exitCode = 1
}
