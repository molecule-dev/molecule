import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modules, owner, reader, eventId, slug] = process.argv.slice(2)
const database = new URL(process.env.MOLECULE_TEST_POSTGRESQL_URL)
assert.ok(['postgres:', 'postgresql:'].includes(database.protocol))
assert.ok(['127.0.0.1', '[::1]', 'localhost'].includes(database.hostname))
assert.match(database.pathname, /^\/rust-[^/]+$/)
assert.match(slug, /^rust-[a-f0-9]+$/)
assert.ok(
  ![...database.searchParams.keys()].some((key) =>
    ['host', 'hostaddr', 'port', 'database', 'dbname', 'service', 'servicefile'].includes(
      key.toLowerCase(),
    ),
  ),
)

const load = (name) => import(pathToFileURL(join(modules, '@molecule', name, 'dist', 'index.js')))
const { setPool, setStore } = await load('api-database')
const { createPool, createStore } = await load('api-database-postgresql')
const { createEventTypeRouter } = await load('api-resource-event-type')
const { default: express } = await import(pathToFileURL(join(modules, 'express', 'index.js')))
const pool = createPool({ connectionString: database.href, max: 4 })
setPool(pool)
setStore(createStore(pool))

const root = '/event-types'
const path = `${root}/${eventId}`
const catalog = `${root}/by-slug/${slug}`
const rules = `${root}/availability/rules`
const app = express()
app.use(express.json())
app.use((request, response, next) => {
  const userId = { owner, reader }[request.get('x-rust-event-actor')]
  if (userId === owner || userId === reader) response.locals.session = { userId }
  next()
})
app.use(root, createEventTypeRouter())
app.use((_error, _request, response, _next) => {
  response.status(500).json({ error: 'Published route failed' })
})
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = `http://127.0.0.1:${server.address().port}`
const cases = []
let stage = 'setup'

async function check(label, status, method, route, actor, input, compare = true) {
  stage = label
  const response = await fetch(base + route, {
    method,
    headers: { 'content-type': 'application/json', 'x-rust-event-actor': actor },
    body: input == null ? undefined : JSON.stringify(input),
    signal: AbortSignal.timeout(5_000),
  })
  assert.equal(response.status, status)
  const body = status === 204 ? null : await response.json()
  if (compare) cases.push({ label, method, route, actor, input: input ?? null, status, body })
  return body
}

try {
  const original = await check('rust-event', 200, 'GET', path, 'owner', null, false)
  assert.equal(original.owner_id, owner)
  assert.equal(original.location_value.address, 'rust-fixture-address')
  const patch = {
    name: 'Rust event updated by Express',
    duration_minutes: 20,
    buffer_before_minutes: 5,
    buffer_after_minutes: 5,
    location_value: null,
    color: 'rust-copper',
  }
  const updated = await check('node-update', 200, 'PUT', path, 'owner', patch, false)
  assert.equal(updated.updated_at, original.updated_at)
  assert.equal(updated.location_value, null)
  const seeded = await check(
    'node-create',
    201,
    'POST',
    root,
    'owner',
    {
      name: 'Rust event created by Express',
      slug: `${slug}-draft`,
      is_active: false,
      position: -1,
      owner_id: reader,
    },
    false,
  )
  assert.equal(seeded.owner_id, owner)
  assert.equal(seeded.duration_minutes, 30)
  const discarded = await check(
    'node-disposable-create',
    201,
    'POST',
    root,
    'owner',
    {
      name: 'Rust disposable',
      slug: `${slug}-disposable`,
    },
    false,
  )
  await check('node-delete', 204, 'DELETE', `${root}/${discarded.id}`, 'owner', null, false)

  const replacement = [
    { day_of_week: 3, start_minute: 540, end_minute: 600, timezone: 'America/Toronto' },
    { day_of_week: 4, start_minute: 540, end_minute: 600, timezone: 'UTC' },
  ]
  const next = await check('node-replace-rules', 200, 'PUT', rules, 'owner', replacement, false)
  assert.equal(next.length, replacement.length)
  for (const [index, rule] of replacement.entries()) {
    assert.equal(next[index].user_id, owner)
    for (const [field, value] of Object.entries(rule)) assert.equal(next[index][field], value)
  }

  await check('unauthenticated-catalog', 401, 'GET', root, 'anonymous')
  await check('unauthenticated-rules', 401, 'GET', rules, 'anonymous')
  await check('foreign-catalog', 200, 'GET', root, 'reader')
  await check('foreign-rules', 200, 'GET', rules, 'reader')
  await check('foreign-detail', 404, 'GET', path, 'reader')
  await check('foreign-update', 404, 'PUT', path, 'reader', { name: 'Denied update' })
  await check('foreign-delete', 404, 'DELETE', path, 'reader')
  await check('deleted', 404, 'GET', `${root}/${discarded.id}`, 'owner')
  await check('draft-public', 404, 'GET', `${root}/by-slug/${seeded.slug}`, 'anonymous')
  await check('draft-detail', 200, 'GET', `${root}/${seeded.id}`, 'owner')
  await check('owner-catalog', 200, 'GET', root, 'owner')
  await check('owner-rules', 200, 'GET', rules, 'owner')
  await check('owner-detail', 200, 'GET', `${path}/`, 'owner')
  await check('public-detail', 200, 'GET', catalog, 'anonymous')
  const availability = `${catalog}/availability`
  const slots = await check(
    'availability',
    200,
    'GET',
    `${availability}?date=2026-07-01`,
    'anonymous',
  )
  assert.deepEqual(slots, {
    duration_minutes: 20,
    slots: [
      { start: '2026-07-01T09:00:00.000Z', end: '2026-07-01T09:20:00.000Z', available: true },
      { start: '2026-07-01T09:30:00.000Z', end: '2026-07-01T09:50:00.000Z', available: true },
    ],
  })
  await check('missing-date', 400, 'GET', availability, 'anonymous')
  await check(
    'duplicate-date',
    400,
    'GET',
    `${availability}?date=2026-07-01&date=2026-07-02`,
    'anonymous',
  )
  await check('invalid-date', 400, 'GET', `${availability}?date=2026-aa-01`, 'anonymous')
  await check('invalid-name-and-slug', 400, 'POST', root, 'owner', { name: '', slug: 'UP!' })
  await check('invalid-duration-and-type', 400, 'PUT', path, 'owner', {
    duration_minutes: 4,
    is_active: 'true',
  })
  await check('invalid-weekday-and-timezone', 400, 'PUT', rules, 'owner', [
    { day_of_week: 7, start_minute: 540, end_minute: 600, timezone: '' },
  ])

  await check('reader-baseline', 200, 'PUT', rules, 'reader', replacement, false)
  const valid = { day_of_week: 2, start_minute: 540, end_minute: 600, timezone: 'UTC' }
  const reversed = { ...valid, start_minute: 610 }
  await check('node-reversed-window', 500, 'PUT', rules, 'reader', [valid, reversed], false)
  const partial = await check('node-partial-replacement', 200, 'GET', rules, 'reader', null, false)
  assert.equal(partial.length, 1)
  assert.equal(partial[0].day_of_week, valid.day_of_week)
  await check('reader-clear', 200, 'PUT', rules, 'reader', [], false)

  process.stdout.write(JSON.stringify({ events: [eventId, seeded.id], cases }))
} catch {
  process.stderr.write(`rust-event-check-${stage}\n`)
  process.exitCode = 1
} finally {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await pool.end()
}
