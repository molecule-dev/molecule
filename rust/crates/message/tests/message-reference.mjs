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
  const { setProvider } = await import(new URL('../../api-realtime/dist/index.js', entry))
  const endpoint = new URL(process.env.MOLECULE_TEST_POSTGRESQL_URL)
  assert.ok(endpoint.pathname.startsWith('/rust-'))
  const schema = `rust-message-${randomUUID()}`
  const admin = createPool({ connectionString: endpoint.href })
  const actors = { first: randomUUID(), second: randomUUID(), outsider: randomUUID() }
  let pool, server
  let ownsSchema = false
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`)
    ownsSchema = true
    endpoint.searchParams.set('options', `-c search_path="${schema}"`)
    pool = createPool({ connectionString: endpoint.href })
    setPool(pool)
    setStore(createStore(pool))
    await pool.query(await readFile(new URL('../src/__setup__/messages.sql', entry), 'utf8'))
    const broadcasts = []
    setProvider({
      async broadcast(room, event, data) {
        broadcasts.push({ room, event, data })
      },
    })
    const app = express()
    app.use(express.json())
    app.use((req, res, next) => {
      const actor = actors[req.header('x-rust-message-actor')]
      if (actor) res.locals.session = { userId: actor }
      next()
    })
    for (const route of routes) app[route.method](route.path, requestHandlerMap[route.handler])
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = `http://127.0.0.1:${server.address().port}`
    async function call(path, method = 'GET', actor = 'first', body) {
      const response = await fetch(`${origin}${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-rust-message-actor': actor },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(3000),
      })
      return {
        status: response.status,
        body: response.status === 204 ? null : await response.json(),
      }
    }

    const root = '/message-threads'
    assert.equal((await call(root, 'GET', 'anonymous')).status, 401)
    async function invalid(path, method, body, error) {
      assert.deepEqual(await call(path, method, 'first', body), {
        status: 400,
        body: { error, errorKey: 'message.error.validationFailed' },
      })
    }
    await invalid(
      root,
      'POST',
      {},
      'participantId: Invalid input: expected string, received undefined',
    )
    await invalid(root, 'POST', { participantId: 'rust-invalid' }, 'Participant ID is invalid')
    const self = await call(root, 'POST', 'first', { participantId: actors.first })
    assert.deepEqual([self.status, self.body.errorKey], [400, 'message.error.selfThread'])
    const [left, right] = await Promise.all([
      call(root, 'POST', 'first', { participantId: `uuid:{{${actors.second}}}` }),
      call(root, 'POST', 'second', { participantId: actors.first }),
    ])
    assert.equal(left.status, 201)
    assert.deepEqual(left, right)
    const id = left.body.id
    const thread = `${root}/${id}`
    const messages = `${thread}/messages`
    const unread = `${root}/unread-count`
    assert.deepEqual((await call(`${root}?offset=999999999999999999999&offset=0`)).body, {
      data: [],
      limit: 50,
      offset: 2147483647,
    })
    assert.equal((await call(thread, 'GET', 'outsider')).status, 403)
    assert.equal((await call(thread, 'GET', 'second')).body.id, id)
    await invalid(
      messages,
      'POST',
      { body: '', attachments: [null, { url: 'bad-url', mime: '' }] },
      'body: Too small: expected string to have >=1 characters, attachments.0: Invalid input: expected object, received null, attachments.1.url: Invalid URL, attachments.1.mime: Too small: expected string to have >=1 characters',
    )
    const attachment = { url: 'https://example.test/rust-fixture', mime: 'text/plain' }
    const first = await call(messages, 'POST', 'first', {
      body: 'rust first',
      attachments: [attachment],
    })
    const second = await call(messages, 'POST', 'first', { body: 'rust second' })
    assert.equal(first.status, 201)
    assert.equal(second.status, 201)
    assert.deepEqual(first.body.attachments, [attachment])
    assert.deepEqual(
      broadcasts.map(({ room, event }) => [room, event]),
      [
        [`thread:${id}`, 'message:sent'],
        [`thread:${id}`, 'message:sent'],
      ],
    )
    for (const [query, count, limit] of [
      ['before=2099-01-01', 2, 50],
      ['before=bad&before=ignored', 2, 50],
      ['limit=1row&limit=20', 1, 1],
    ]) {
      const page = await call(`${messages}?${query}`)
      assert.equal(page.status, 200)
      assert.equal(page.body.data.length, count)
      assert.equal(page.body.limit, limit)
    }
    const invalidCursor = `${messages}?before=not-a-date`
    assert.deepEqual(await call(invalidCursor), {
      status: 400,
      body: { error: 'Invalid message timestamp', errorKey: 'message.error.validationFailed' },
    })
    assert.equal((await call(invalidCursor, 'GET', 'outsider')).status, 403)
    assert.deepEqual((await call(unread, 'GET', 'second')).body, { unreadCount: 2 })
    assert.equal((await call(`${thread}/read`, 'POST', 'second')).status, 204)
    assert.equal(broadcasts.at(-1).event, 'message:read')
    assert.equal(broadcasts.at(-1).data.readerId, actors.second)
    assert.deepEqual((await call(unread, 'GET', 'second')).body, { unreadCount: 0 })

    const message = `${root}/messages/${first.body.id}`
    await invalid(message, 'PATCH', { body: '\uFEFF' }, 'body: Message body must be non-empty')
    assert.equal((await call(message, 'PATCH', 'second', { body: 'rust denied' })).status, 404)
    assert.equal((await call(message, 'DELETE', 'outsider')).status, 404)
    const edited = await call(message, 'PATCH', 'first', { body: 'rust edited' })
    assert.equal(edited.status, 200)
    assert.equal(edited.body.body, 'rust edited')
    assert.equal((await call(message, 'DELETE')).status, 204)
    const deleted = (await call(messages, 'GET', 'second')).body.data.find(
      (row) => row.id === first.body.id,
    )
    assert.equal(deleted.body, '')
    assert.deepEqual(deleted.attachments, [])
    assert.equal(typeof deleted.deletedAt, 'string')
    assert.equal((await call(message, 'PATCH', 'first', { body: 'rust refused' })).status, 404)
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
  process.stdout.write('Published direct messages, realtime events, and cursors passed\n')
} catch {
  process.stderr.write('Published direct-message lifecycle or cursor contract failed\n')
  process.exitCode = 1
}
