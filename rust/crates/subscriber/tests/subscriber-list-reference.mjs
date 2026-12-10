import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

async function checkList() {
  const module = pathToFileURL(process.argv[2])
  const postgres = pathToFileURL(process.argv[3])
  const express = createRequire(module)('express')
  const { requestHandlerMap } = await import(module)
  const { setPool, setStore } = await import(new URL('../../api-database/dist/index.js', module))
  const { createPool, createStore } = await import(postgres)
  const url = process.env.MOLECULE_TEST_POSTGRESQL_URL
  assert.ok(new URL(url).pathname.startsWith('/rust-'))
  const pool = createPool({ connectionString: url })
  const topic = `rust-subscriber-${randomUUID()}`
  let server
  let seeded = false
  try {
    setPool(pool)
    setStore(createStore(pool))
    await pool.query(await readFile(new URL('../src/__setup__/subscribers.sql', module), 'utf8'))
    await pool.query(
      `INSERT INTO subscribers (channel, address, topic, status, "confirmToken", "unsubscribeToken")
       VALUES ('email', $1, $2, 'confirmed', $3, $4)`,
      [`${topic}@example.test`, topic, `rust-${randomUUID()}`, `rust-${randomUUID()}`],
    )
    seeded = true
    const app = express()
    const userId = randomUUID()
    app.use((_req, res, next) => {
      res.locals.session = { userId, isAdmin: true }
      next()
    })
    app.get('/subscribers', requestHandlerMap.list)
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = `http://127.0.0.1:${server.address().port}/subscribers?topic=${topic}`
    async function read(extra) {
      const response = await fetch(`${base}&${extra}`, { signal: AbortSignal.timeout(3000) })
      return { status: response.status, body: await response.json() }
    }
    const numeric = await read('page=0x2&limit=%201e0%20')
    assert.deepEqual(numeric, { status: 200, body: { data: [], total: 1, page: 2, limit: 1 } })
    const repeated = await read('page=2&page=2&limit=1&limit=1')
    assert.equal(repeated.status, 200)
    assert.deepEqual([repeated.body.total, repeated.body.page, repeated.body.limit], [1, 1, 20])
    assert.equal(repeated.body.data.length, 1)
    assert.equal(repeated.body.data[0].confirmToken, undefined)
    assert.equal(repeated.body.data[0].unsubscribeToken, undefined)
    for (const [query, key] of [
      ['channel=email&channel=sms', 'subscriber.error.invalidChannel'],
      ['status=confirmed&status=pending', 'subscriber.error.invalidStatus'],
    ]) {
      const response = await read(query)
      assert.equal(response.status, 400)
      assert.equal(response.body.errorKey, key)
    }
  } finally {
    try {
      if (server) {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      }
      if (seeded) await pool.query('DELETE FROM subscribers WHERE topic = $1', [topic])
    } finally {
      await pool.end()
    }
  }
}

try {
  await checkList()
  process.stdout.write('Published subscriber pagination and validation passed\n')
} catch {
  process.stderr.write('Published subscriber pagination or validation failed\n')
  process.exitCode = 1
}
