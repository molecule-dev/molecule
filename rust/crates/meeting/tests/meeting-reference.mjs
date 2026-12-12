import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modules, owner, stranger, seededMeeting, seededAction] = process.argv.slice(2)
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
const { createMeetingRouter } = await load('api-resource-meeting')
const { default: express } = await import(pathToFileURL(join(modules, 'express', 'index.js')))
const pool = createPool({ connectionString: endpoint.href, max: 3 })
setPool(pool)
setStore(createStore(pool))
const app = express()
app.use(express.json())
app.use((request, response, next) => {
  const user = request.get('x-rust-meeting-actor')
  if (user === owner || user === stranger) response.locals.session = { userId: user }
  next()
})
app.use('/meetings', createMeetingRouter())
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = `http://127.0.0.1:${server.address().port}`
async function call(method, path, user, body) {
  const response = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(user ? { 'x-rust-meeting-actor': user } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  })
  return [response.status, response.status === 204 ? null : await response.json()]
}

try {
  const root = '/meetings'
  const meeting = `${root}/${seededMeeting}`
  const actions = `${meeting}/action-items`
  const nativeAction = `${actions}/${seededAction}`
  const unauthorized = await call('GET', root)
  const isolated = await call('GET', meeting, stranger)
  const invalid = await call('POST', root, owner, {
    title: '',
    attendees: [{ name: 'rust', email: 'invalid' }],
  })
  const native = await call('GET', meeting, owner)
  const nativeActions = await call('GET', actions, owner)
  assert.equal(native[0], 200)
  assert.equal(nativeActions[0], 200)
  const updated = await call('PUT', meeting, owner, {
    status: 'completed',
    started_at: '2026-06-01T09:32:00.100+02:00',
    ended_at: '2026-06-01T09:32:02.620+02:00',
    transcript: 'rust synthetic transcript',
    summary: 'rust synthetic summary',
  })
  assert.equal(updated[0], 200)
  assert.equal(updated[1].duration_seconds, 3)
  const updatedAction = await call('PUT', nativeAction, owner, {
    is_completed: true,
    assignee: 'rust-published-assignee',
    due_date: '2028-02-29',
  })
  assert.equal(updatedAction[0], 200)
  assert.equal(updatedAction[1].due_date, '2028-02-29')
  const created = await call('POST', root, owner, {
    title: 'rust-published-meeting',
    scheduled_at: '2026-06-05T14:30:00Z',
    attendees: [{ name: 'Rust attendee', email: 'rust-meetings@example.test' }],
  })
  assert.equal(created[0], 201)
  const createdActions = `${root}/${created[1].id}/action-items`
  const createdAction = await call('POST', createdActions, owner, {
    description: 'rust published follow-up',
    due_date: '2026-06-08',
    source_excerpt: 'rust synthetic excerpt',
  })
  assert.equal(createdAction[0], 201)
  const nestedMismatch = await call('PUT', `${createdActions}/${seededAction}`, owner, {
    is_completed: true,
  })
  const list = await call('GET', `${root}?status=scheduled&page=1&limit=1`, owner)
  process.stdout.write(
    JSON.stringify({
      unauthorized,
      isolated,
      invalid,
      native,
      nativeActions,
      updated,
      updatedAction,
      created,
      createdAction,
      nestedMismatch,
      list,
    }),
  )
} finally {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await pool.end()
}
