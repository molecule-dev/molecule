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
    app.use(express.json())
    const userId = randomUUID()
    app.use((req, res, next) => {
      if (req.header('x-rust-subscriber-role') !== 'anonymous') {
        res.locals.session = {
          userId,
          isAdmin: req.header('x-rust-subscriber-role') !== 'ordinary',
        }
      }
      next()
    })
    app.post('/subscribers', requestHandlerMap.subscribe)
    app.get('/subscribers', requestHandlerMap.list)
    app.get('/subscribers/confirm/:token', requestHandlerMap.confirm)
    app.post('/subscribers/unsubscribe/:token', requestHandlerMap.unsubscribe)
    app.get('/subscribers/:id', requestHandlerMap.read)
    app.delete('/subscribers/:id', requestHandlerMap.del)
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
    await checkLifecycle(`http://127.0.0.1:${server.address().port}`, `${topic}-lifecycle`)
  } finally {
    try {
      if (server) {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      }
      if (seeded)
        await pool.query('DELETE FROM subscribers WHERE topic IN ($1, $2)', [
          topic,
          `${topic}-lifecycle`,
        ])
    } finally {
      await pool.end()
    }
  }
}

async function checkLifecycle(base, topic) {
  const metadata = ['rust-topic', { locale: 'en' }]
  const body = JSON.stringify({
    channel: 'email',
    address: `${topic}@example.test`,
    topic,
    metadata,
  })
  async function call(path, method = 'GET', role = 'admin', payload) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-rust-subscriber-role': role },
      body: payload,
      signal: AbortSignal.timeout(3000),
    })
    return { status: response.status, body: response.status === 204 ? null : await response.json() }
  }
  assert.equal((await call('/subscribers', 'POST', 'anonymous', body)).status, 401)
  assert.equal((await call('/subscribers', 'POST', 'ordinary', body)).status, 403)
  const created = await call('/subscribers', 'POST', 'admin', body)
  assert.equal(created.status, 201)
  const { confirmToken, unsubscribeToken, subscriber } = created.body
  assert.ok(
    /^[\w-]{43}$/.test(confirmToken) &&
      /^[\w-]{43}$/.test(unsubscribeToken) &&
      confirmToken !== unsubscribeToken,
  )
  assert.equal(subscriber.status, 'pending')
  assert.deepEqual(subscriber.metadata, metadata)
  const path = `/subscribers/${subscriber.id}`
  assert.equal((await call(path, 'GET', 'ordinary')).status, 403)
  const read = await call(path)
  assert.equal(read.status, 200)
  assert.deepEqual(read.body, subscriber)
  assert.equal((await call('/subscribers', 'POST', 'admin', body)).status, 409)
  const confirm = `/subscribers/confirm/${confirmToken}`
  const unsubscribe = `/subscribers/unsubscribe/${unsubscribeToken}`
  const verified = await call(confirm, 'GET', 'anonymous')
  assert.equal(verified.status, 200)
  assert.equal(verified.body.status, 'confirmed')
  assert.ok(verified.body.confirmedAt)
  assert.deepEqual(await call(confirm), verified)
  const removed = await call(unsubscribe, 'POST', 'anonymous')
  assert.equal(removed.status, 200)
  assert.equal(removed.body.status, 'unsubscribed')
  assert.ok(removed.body.unsubscribedAt)
  assert.deepEqual(await call(unsubscribe, 'POST'), removed)
  assert.equal((await call(confirm)).status, 409)
  assert.deepEqual(removed.body.metadata, metadata)
  assert.ok(
    !Object.hasOwn(removed.body, 'confirmToken') &&
      !Object.hasOwn(removed.body, 'unsubscribeToken'),
  )
  assert.equal((await call(path, 'DELETE')).status, 204)
  assert.equal((await call(path)).status, 404)
}

try {
  await checkList()
  process.stdout.write('Published subscriber lifecycle, pagination and validation passed\n')
} catch {
  process.stderr.write('Published subscriber lifecycle, pagination or validation failed\n')
  process.exitCode = 1
}
