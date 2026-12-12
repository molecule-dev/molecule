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
  const endpoint = process.env.MOLECULE_TEST_POSTGRESQL_URL
  assert.ok(new URL(endpoint).pathname.startsWith('/rust-'))
  const resourceId = `rust-thread-${randomUUID()}`
  const owner = randomUUID()
  const stranger = randomUUID()
  const pool = createPool({ connectionString: endpoint })
  let server
  try {
    setPool(pool)
    setStore(createStore(pool))
    await pool.query(await readFile(new URL('../src/__setup__/threads.sql', entry), 'utf8'))
    const app = express()
    app.use(express.json())
    app.use((req, res, next) => {
      const actor = req.header('x-rust-thread-actor')
      if (actor !== 'anonymous')
        res.locals.session = { userId: actor === 'stranger' ? stranger : owner }
      next()
    })
    for (const route of routes) app[route.method](route.path, requestHandlerMap[route.handler])
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = `http://127.0.0.1:${server.address().port}`
    async function call(path, method = 'GET', actor = 'owner', body) {
      const response = await fetch(`${origin}${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-rust-thread-actor': actor },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(3000),
      })
      return {
        status: response.status,
        body: response.status === 204 ? null : await response.json(),
      }
    }
    assert.equal((await call('/threads', 'GET', 'anonymous')).status, 401)
    const invalid = await call('/threads', 'POST', 'owner', {
      title: '',
      resourceType: null,
      resourceId: '',
    })
    assert.equal(invalid.status, 400)
    assert.deepEqual(invalid.body, {
      error:
        'title: Too small: expected string to have >=1 characters, resourceType: Invalid input: expected string, received null, resourceId: Too small: expected string to have >=1 characters',
      errorKey: 'thread.error.validationFailed',
    })
    async function create(title) {
      const result = await call('/threads', 'POST', 'owner', {
        title,
        resourceId,
        resourceType: 'order',
      })
      assert.equal(result.status, 201)
      assert.equal(result.body.creatorId, owner)
      return result.body.id
    }
    const id = await create('Rust private notes')
    const second = await create('Rust separate thread')
    const thread = `/threads/${id}`
    const messages = `${thread}/messages`
    assert.equal((await call(thread, 'GET', 'stranger')).status, 404)
    assert.equal((await call(messages, 'GET', 'stranger')).status, 404)
    assert.equal((await call(messages, 'POST', 'stranger', { body: 'rust denied' })).status, 404)
    assert.equal(
      (await call(`${thread}/read`, 'POST', 'owner', { lastReadMessageId: null })).status,
      400,
    )
    await pool.query(
      'UPDATE threads SET "updatedAt" = $1 WHERE "creatorId" = $2 AND id IN ($3,$4)',
      ['2026-01-01T00:00:00Z', owner, id, second],
    )
    const list = `/threads?resourceId=${resourceId}&limit=2&limit=1&closed=false&closed=true`
    const ordered = await call(list)
    assert.equal(ordered.status, 200)
    assert.deepEqual(
      ordered.body.data.map((row) => row.id),
      [id, second].sort(),
    )
    assert.deepEqual([ordered.body.limit, ordered.body.total], [2, 2])
    assert.equal((await call(list, 'GET', 'stranger')).body.total, 0)

    const firstMessage = await call(messages, 'POST', 'owner', { body: 'rust first note' })
    const secondMessage = await call(messages, 'POST', 'owner', { body: 'rust second note' })
    assert.equal(firstMessage.status, 201)
    assert.equal(secondMessage.status, 201)
    for (const [message, date] of [
      [firstMessage, '2026-01-01T00:00:00.000Z'],
      [secondMessage, '2026-01-01T00:00:00.001Z'],
    ]) {
      await pool.query(
        'UPDATE thread_messages SET "createdAt" = $1 WHERE id = $2 AND "threadId" = $3',
        [date, message.body.id, id],
      )
    }
    assert.deepEqual((await call('/threads/unread')).body, { count: 1 })
    assert.deepEqual((await call('/threads/unread', 'GET', 'stranger')).body, { count: 0 })
    const page = await call(`${messages}?limit=1extra&limit=3&offset=1&offset=0`)
    assert.equal(page.status, 200)
    assert.deepEqual([page.body.limit, page.body.offset, page.body.total], [1, 1, 2])
    assert.equal(page.body.data[0].id, secondMessage.body.id)
    for (const [message, unread] of [
      [firstMessage, 1],
      [secondMessage, 0],
    ]) {
      const cursor = { lastReadMessageId: message.body.id }
      assert.equal((await call(`${thread}/read`, 'POST', 'owner', cursor)).status, 204)
      assert.equal((await call(`${thread}/read`, 'POST', 'owner', cursor)).status, 204)
      assert.deepEqual((await call('/threads/unread')).body, { count: unread })
    }
    const edit = `/threads/messages/${secondMessage.body.id}`
    assert.equal((await call(edit, 'PUT', 'stranger', { body: 'rust denied' })).status, 404)
    const updated = await call(edit, 'PUT', 'owner', { body: 'rust edited' })
    assert.equal(updated.status, 200)
    assert.equal(updated.body.body, 'rust edited')
    assert.equal(typeof updated.body.editedAt, 'string')
    assert.equal((await call(thread, 'PATCH', 'owner', { closed: true })).body.closed, true)
    const closed = await call(messages, 'POST', 'owner', { body: 'rust closed' })
    assert.deepEqual([closed.status, closed.body.errorKey], [404, 'thread.error.closedOrNotFound'])
    assert.equal((await call(edit, 'DELETE', 'owner')).status, 204)
    assert.deepEqual((await call('/threads/unread')).body, { count: 1 })
    assert.equal((await call(thread, 'DELETE', 'owner')).status, 204)
    assert.equal((await call(messages)).status, 404)
  } finally {
    try {
      if (server) {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
        await pool.query('DELETE FROM threads WHERE "creatorId" = $1 AND "resourceId" = $2', [
          owner,
          resourceId,
        ])
      }
    } finally {
      await pool.end()
    }
  }
}

try {
  await verify()
  process.stdout.write('Published thread visibility, pagination, and message lifecycle passed\n')
} catch {
  process.stderr.write('Published thread lifecycle or pagination failed\n')
  process.exitCode = 1
}
