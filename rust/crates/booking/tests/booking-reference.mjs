import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modules, owner, stranger, seeded] = process.argv.slice(2)
const endpoint = new URL(process.env.MOLECULE_TEST_POSTGRESQL_URL)
assert.ok(['postgres:', 'postgresql:'].includes(endpoint.protocol))
assert.ok(['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname))
assert.match(endpoint.pathname, /^\/rust-[^/]+$/)
assert.ok(
  ![...endpoint.searchParams.keys()].some((name) =>
    ['host', 'hostaddr', 'port', 'database', 'dbname', 'service', 'servicefile'].includes(
      name.toLowerCase(),
    ),
  ),
)
const load = (name) => import(pathToFileURL(join(modules, '@molecule', name, 'dist', 'index.js')))
const { setPool, setStore } = await load('api-database')
const { createPool, createStore } = await load('api-database-postgresql')
const { routes, requestHandlerMap } = await load('api-resource-booking')
const { default: express } = await import(pathToFileURL(join(modules, 'express', 'index.js')))
const pool = createPool({ connectionString: endpoint.href, max: 3 })
setPool(pool)
setStore(createStore(pool))
const app = express()
app.use(express.json())
app.use((request, response, next) => {
  const user = request.get('x-rust-booking-actor')
  if (user === owner || user === stranger) response.locals.session = { userId: user }
  next()
})
for (const route of routes) app[route.method](route.path, requestHandlerMap[route.handler])
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = `http://127.0.0.1:${server.address().port}`
const result = {}
let stage = 'initial'

async function check(label, expected, method, path, user, body) {
  stage = label
  const response = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(user ? { 'x-rust-booking-actor': user } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  })
  assert.equal(response.status, expected)
  const data = await response.json()
  result[label] = [response.status, data]
  return data
}

try {
  const root = '/bookings'
  const booking = `${root}/${seeded}`
  const initial = await check('initial', 200, 'GET', booking, owner)
  const { resourceId, resourceType } = initial
  const input = (startTime, duration) => ({ resourceId, resourceType, startTime, duration })
  const availability = `${root}/availability/${resourceType}/${resourceId}`
  const slots = `${availability}?date=2026-06-05&duration=30`

  await check('unauthorized', 401, 'GET', root)
  await check('isolated', 403, 'GET', booking, stranger)
  await check('strangerCancel', 403, 'POST', `${booking}/cancel`, stranger, {})
  await check('missing', 400, 'POST', root, owner, {})
  await check('invalidDuration', 400, 'POST', root, owner, input('2026-06-05T18:00:00Z', 0))
  await check('missingDate', 400, 'GET', availability, owner)
  await check('slotsBefore', 200, 'GET', slots, owner)
  await check('conflict', 409, 'POST', root, stranger, input('2026-06-05T08:15:00.000Z', 15))

  const created = await check('created', 201, 'POST', root, owner, {
    ...input('2026-06-05T14:00:00.000Z', 30),
    notes: 'rust published booking',
    metadata: { fixture: 'rust-published' },
  })
  await check('rescheduleConflict', 409, 'PUT', `${booking}/reschedule`, owner, {
    startTime: created.startTime,
  })
  const moved = await check('rescheduled', 200, 'PUT', `${booking}/reschedule`, owner, {
    startTime: '2026-06-05T10:00:00.000Z',
    duration: 60,
  })
  assert.equal(moved.endTime, '2026-06-05T11:00:00.000Z')
  const confirmed = await check('confirmed', 200, 'POST', `${booking}/confirm`, owner, {})
  assert.equal(confirmed.status, 'confirmed')
  const completed = await check('completed', 200, 'POST', `${booking}/complete`, owner, {})
  assert.equal(completed.status, 'completed')
  const cancelled = await check('cancelled', 200, 'POST', `${root}/${created.id}/cancel`, owner, {
    reason: 'rust synthetic cancellation',
  })
  assert.equal(cancelled.status, 'cancelled')

  await check('terminalConfirm', 409, 'POST', `${booking}/confirm`, owner, {})
  await check('terminalComplete', 409, 'POST', `${booking}/complete`, owner, {})
  await check('terminalReschedule', 409, 'PUT', `${booking}/reschedule`, owner, {
    startTime: '2026-06-05T18:00:00.000Z',
  })
  const later = await check('slotsAfter', 200, 'GET', slots, owner)
  assert.deepEqual(
    [later[0].available, later[2].available, later[6].available],
    [true, false, true],
  )
  await check(
    'filteredList',
    200,
    'GET',
    `${root}?status=completed&from=2026-06-05&to=2026-06-06&page=1&limit=1`,
    owner,
  )
  await check('emptyList', 200, 'GET', root, stranger)
  process.stdout.write(JSON.stringify(result))
} catch {
  process.stderr.write(`rust-booking-check-${stage}\n`)
  process.exitCode = 1
} finally {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await pool.end()
}
