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
  const { bond } = await import(new URL('../../api-bond/dist/index.js', module))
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
    app.set('trust proxy', 'loopback')
    app.use(express.json())
    const userId = randomUUID()
    const otherId = randomUUID()
    app.use((req, res, next) => {
      const role = req.header('x-rust-subscriber-role')
      if (role !== 'anonymous') {
        res.locals.session = {
          userId: role === 'other' ? otherId : userId,
          isAdmin: role !== 'ordinary',
        }
      }
      next()
    })
    const handlers = requestHandlerMap
    app.post('/subscribers', handlers.requireAdmin, handlers.rateLimitSubscribe, handlers.subscribe)
    app.get('/subscribers', handlers.requireAdmin, handlers.list)
    app.get('/subscribers/confirm/:token', handlers.rateLimitConfirm, handlers.confirm)
    app.post('/subscribers/unsubscribe/:token', handlers.rateLimitUnsubscribe, handlers.unsubscribe)
    app.get('/subscribers/:id', handlers.requireAdmin, handlers.read)
    app.delete('/subscribers/:id', handlers.requireAdmin, handlers.del)
    app.use((error, _req, res, next) => {
      // Render the two documented authorizer errors as the application does.
      if (error === 'Unauthorized.') {
        return res.status(401).json({ error, errorKey: 'resource.error.unauthorized' })
      }
      if (error === 'Admin access required to manage subscribers') {
        return res.status(403).json({ error, errorKey: 'subscriber.error.forbidden' })
      }
      return next(error)
    })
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
    await checkThrottles(`http://127.0.0.1:${server.address().port}`, bond, userId, otherId)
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

async function checkThrottles(base, bond, userId, otherId) {
  const buckets = new Map()
  bond('rate-limit', {
    async consume(key) {
      const count = (buckets.get(key) ?? 0) + 1
      buckets.set(key, count)
      return {
        allowed: count === 1,
        total: 1,
        remaining: 0,
        resetAt: new Date(Date.now() + 60_000),
        retryAfter: 60,
      }
    },
  })
  async function check(path, method, role, status, ip = '192.0.2.4') {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-rust-subscriber-role': role,
        'x-forwarded-for': ip,
      },
      body: method === 'POST' ? '{}' : undefined,
      signal: AbortSignal.timeout(3000),
    })
    assert.equal(response.status, status)
    const data = await response.json()
    if (status === 401) assert.equal(response.headers.get('ratelimit-limit'), null)
    else {
      assert.equal(response.headers.get('ratelimit-limit'), '1')
      assert.equal(response.headers.get('ratelimit-remaining'), '0')
      assert.ok(Number(response.headers.get('ratelimit-reset')) > 0)
    }
    if (status === 429) {
      assert.equal(response.headers.get('retry-after'), '60')
      assert.equal(data.errorKey, 'rateLimit.error.tooManyRequests')
    }
  }
  await check('/subscribers', 'POST', 'anonymous', 401)
  await check('/subscribers', 'POST', 'admin', 400)
  await check('/subscribers', 'POST', 'admin', 429, '192.0.2.5')
  await check('/subscribers', 'POST', 'other', 400)
  await check('/subscribers/confirm/rust-missing', 'GET', 'anonymous', 404)
  await check('/subscribers/confirm/rust-other', 'GET', 'anonymous', 429)
  await check('/subscribers/confirm/rust-other', 'GET', 'anonymous', 404, '192.0.2.5')
  await check('/subscribers/unsubscribe/rust-missing', 'POST', 'anonymous', 404)
  await check('/subscribers/unsubscribe/rust-other', 'POST', 'anonymous', 429)
  assert.deepEqual(Object.fromEntries(buckets), {
    [`resource:subscriber:subscribe:actor:${userId}`]: 2,
    [`resource:subscriber:subscribe:actor:${otherId}`]: 1,
    'resource:subscriber:confirm:ip:192.0.2.4': 2,
    'resource:subscriber:confirm:ip:192.0.2.5': 1,
    'resource:subscriber:unsubscribe:ip:192.0.2.4': 2,
  })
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
  process.stdout.write(
    'Published subscriber lifecycle, pagination, validation and rate limits passed\n',
  )
} catch {
  process.stderr.write('Published subscriber lifecycle, pagination or validation failed\n')
  process.exitCode = 1
}
