import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { basename } from 'node:path'
import { pathToFileURL } from 'node:url'

const native = new URL(process.argv[2])
assert.equal(native.hostname, '127.0.0.1')
const database = process.argv[3]
assert.ok(database === 'sqlite' || database === 'postgresql')
const module = pathToFileURL(process.env.MOLECULE_TEST_JOURNAL_JS_MODULE)
const driver = pathToFileURL(process.env.MOLECULE_TEST_JOURNAL_DRIVER_MODULE)
const target = process.env.MOLECULE_TEST_JOURNAL_TARGET
if (database === 'sqlite') assert.match(basename(target), /^rust-/)
else assert.match(new URL(target).pathname, /^\/rust-/)
const express = createRequire(module)('express')
const { createJournalEntryRouter } = await import(module)
const { setPool, setStore } = await import(new URL('../../api-database/dist/index.js', module))
const { createPool, createStore } = await import(driver)
const pool = createPool(database === 'sqlite' ? { path: target } : { connectionString: target })
const owner = randomUUID()
const outsider = randomUUID()
const today = new Date().toISOString().slice(0, 10)
const yesterday = new Date(Date.parse(today) - 86_400_000).toISOString().slice(0, 10)
let server

async function journey(base, headersForRole) {
  async function call(path, method = 'GET', role = 'owner', body) {
    const response = await fetch(new URL(path, base), {
      method,
      headers: { 'content-type': 'application/json', ...headersForRole(role) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(4_000),
    })
    return response
  }
  async function read(path, status, options = []) {
    const response = await call(path, ...options)
    assert.equal(response.status, status, `${options[0] ?? 'GET'} ${path}`)
    return response.json()
  }
  const snapshot = {}
  snapshot.anonymous = await read('/entries', 401, ['GET', 'anonymous'])
  snapshot.invalid = await read('/entries', 400, ['POST', 'owner', { body: '' }])
  const first = await read('/entries', 201, [
    'POST',
    'owner',
    {
      title: 'rust-today, "quoted"',
      body: '\uFEFFrust-note\u00a0with\u0085text\nnext',
      tags: ['rust-one', 'rust-two'],
      mood: 'good',
      written_at: today,
    },
  ])
  const second = await read('/entries', 201, [
    'POST',
    'owner',
    { body: 'rust-previous day', written_at: yesterday },
  ])
  assert.match(first.id, /^[a-f0-9-]{36}$/)
  assert.match(second.id, /^[a-f0-9-]{36}$/)
  assert.notEqual(first.id, second.id)
  const idLabels = new Map([
    [first.id, 'rust-today'],
    [second.id, 'rust-yesterday'],
  ])
  const normalize = (entry) => ({ ...entry, id: idLabels.get(entry.id) })
  const path = `/entries/${first.id}`
  snapshot.created = normalize(first)
  snapshot.previous = normalize(second)
  snapshot.latest = (await read('/entries?limit=0x1', 200)).map(normalize)
  snapshot.duplicate = (await read('/entries?limit=1&limit=1', 200)).map(normalize)
  snapshot.foreign = await read(path, 404, ['GET', 'outsider'])
  assert.equal((await call(path, 'DELETE', 'outsider')).status, 404)
  snapshot.updated = normalize(
    await read(path, 200, [
      'PUT',
      'owner',
      {
        body: 'rust-revised \uFEFFplain\u00a0body',
        mood: 'low',
      },
    ]),
  )
  snapshot.read = normalize(await read(path, 200))
  snapshot.streak = await read('/streak', 200)
  assert.deepEqual(snapshot.streak, { streak: 2 })
  snapshot.exports = {}
  for (const format of ['json', 'csv', 'txt']) {
    const response = await call(`/export/${format}`)
    assert.equal(response.status, 200)
    const contentType = response.headers.get('content-type')
    const disposition = response.headers.get('content-disposition')
    assert.equal(disposition, `attachment; filename="journal-${today}.${format}"`)
    let body
    if (format === 'json') {
      const parsed = await response.json()
      assert.ok(Number.isFinite(Date.parse(parsed.exported_at)))
      body = parsed.records.map(normalize)
    } else {
      body = (await response.text())
        .replaceAll(first.id, 'rust-today')
        .replaceAll(second.id, 'rust-yesterday')
      if (format === 'txt') {
        const firstLine = body.split('\n')[0]
        assert.ok(Number.isFinite(Date.parse(firstLine.replace('Journal export — ', ''))))
        body = body.replace(/^Journal export — .*\n/, 'Journal export\n')
      }
    }
    snapshot.exports[format] = { contentType, disposition, body }
  }
  snapshot.unsupported = await read('/export/pdf', 400)
  const deleted = await call(path, 'DELETE')
  assert.equal(deleted.status, 204)
  assert.equal(await deleted.text(), '')
  snapshot.missing = await read(path, 404)
  return snapshot
}

try {
  setPool(pool)
  setStore(createStore(pool))
  const app = express()
  app.use(express.json())
  app.use((req, res, next) => {
    const role = req.header('x-rust-journal-role')
    if (role === 'owner' || role === 'outsider') {
      res.locals.session = { userId: role === 'owner' ? owner : outsider }
    }
    next()
  })
  app.use(createJournalEntryRouter())
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const published = await journey(`http://127.0.0.1:${server.address().port}`, (role) => ({
    'x-rust-journal-role': role,
  }))
  const rust = await journey(native, (role) => {
    const token =
      role === 'owner'
        ? process.env.MOLECULE_TEST_JOURNAL_OWNER_TOKEN
        : role === 'outsider'
          ? process.env.MOLECULE_TEST_JOURNAL_OUTSIDER_TOKEN
          : undefined
    return token ? { authorization: `Bearer ${token}` } : {}
  })
  assert.deepEqual(rust, published)
} finally {
  if (server) {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
  await pool.end()
}
