import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modules, prefix, actor, other, nativeId] = process.argv.slice(2)
const endpoint = process.env.MOLECULE_TEST_POSTGRESQL_URL
assert.ok(endpoint && new URL(endpoint).pathname.startsWith('/rust-'))
assert.match(prefix, /^rust-feed-[a-z0-9]+$/u)
const load = (name) => import(pathToFileURL(join(modules, '@molecule', name, 'dist', 'index.js')))
const { setPool, setStore } = await load('api-database')
const { createPool, createStore } = await load('api-database-postgresql')
const { routes, requestHandlerMap } = await load('api-resource-activity-feed')
const { default: express } = await import(pathToFileURL(join(modules, 'express', 'index.js')))
const pool = createPool({ connectionString: endpoint, max: 3 })
setPool(pool)
setStore(createStore(pool))
const app = express()
app.use(express.json())
app.use((request, response, next) => {
  const user = request.get('x-rust-activity-fixture-actor')
  if (user === actor || user === other) response.locals.session = { userId: user }
  next()
})
for (const { method, path, handler } of routes) app[method](path, requestHandlerMap[handler])
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = `http://127.0.0.1:${server.address().port}`
async function call(path, user, body) {
  const response = await fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-rust-activity-fixture-actor': user, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  })
  return [response.status, response.status === 204 ? null : await response.json()]
}
try {
  const [created, posted] = await call('/activities', other, {
    actorId: actor,
    action: 'rust-published',
    resourceType: prefix,
    resourceId: 'rust-target',
    metadata: { origin: 'rust-published' },
  })
  assert.equal(created, 201)
  assert.equal(posted.actorId, other)
  const feed = await call(
    `/activities/feed?resourceType=${prefix}&limit=1draft&limit=8&offset=1draft&offset=0`,
    actor,
  )
  assert.equal(feed[0], 200)
  assert.equal(feed[1].data[0].id, nativeId)
  const timeline = await call(`/activities/${prefix}/rust-target`, actor)
  assert.equal(timeline[0], 200)
  assert.equal(timeline[1].data[0].id, posted.id)
  const invalidActivity = await call('/activities', actor, {
    action: 42,
    resourceType: '',
    metadata: [],
  })
  assert.equal(invalidActivity[0], 400)
  const invalidCursor = await call('/activities/seen', actor, { upToId: 'rust-invalid-cursor' })
  assert.equal(invalidCursor[0], 500)
  const [mark] = await call('/activities/seen', actor, { upToId: posted.id })
  assert.equal(mark, 204)
  const [unseen, { count }] = await call('/activities/unseen', actor)
  assert.equal(unseen, 200)
  process.stdout.write(
    JSON.stringify({
      posted,
      feed,
      timeline,
      invalidActivity,
      invalidCursor,
      unseenAfterPublishedMark: count,
    }),
  )
} finally {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await pool.end()
}
