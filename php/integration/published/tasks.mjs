import { taskRouter } from '@molecule/api-resource-task'
import { setPool, setStore } from '@molecule/api-database'
import { createPool, createStore } from '@molecule/api-database-sqlite'
const pool = createPool({ path: ':memory:' })
setPool(pool)
setStore(createStore(pool))
await pool.query(
  'CREATE TABLE tasks (id TEXT PRIMARY KEY, owner_id TEXT, parent_id TEXT,title TEXT,description TEXT,priority INTEGER,due_date TEXT,due_time TEXT,recurrence_rule TEXT,position REAL,is_completed INTEGER,completed_at TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP,updated_at TEXT DEFAULT CURRENT_TIMESTAMP)',
)
const entries = []
const a = '11111111-1234-4234-8234-111111111111',
  b = '22222222-1234-4234-8234-222222222222'
async function call(method, path, body = {}, who = a, query = {}) {
  const route = taskRouter.stack.find((s) => s.route.methods[method] && s.route.path === path).route
  const item = { method, path, body, who, query, status: 200, response: null }
  const req = {
    params: path === '/:id' ? { id: body.id } : {},
    body: path === '/:id' ? (body.patch ?? {}) : body,
    query,
  }
  const res = {
    locals: { session: who ? { userId: who } : undefined },
    status(s) {
      item.status = s
      return this
    },
    json(data) {
      item.response = data
    },
    end() {},
  }
  for (const layer of route.stack) {
    let proceed = false
    await layer.handle(req, res, (err) => {
      if (err) throw err
      proceed = true
    })
    if (!proceed) break
  }
  entries.push(item)
  return item.response
}
try {
  await call('get', '/', {}, null)
  for (const body of [
    {},
    { title: '' },
    { title: 45 },
    { title: 'x', priority: 5, description: null, parent_id: 'bad', due_date: '2025-02-29' },
    { title: 'x', priority: 2.5, due_time: 3 },
    { title: 'x'.repeat(1001) },
  ])
    await call('post', '/', body)
  for (const query of [
    { limit: '501', offset: '-1' },
    { completed: 'bad', filter: 'missing' },
    { due_date: '2026-02-29', parent_id: 'bad' },
  ])
    await call('get', '/', {}, a, query)
  await call('post', '/reorder', { tasks: [] })
  await call('post', '/reorder', { tasks: [{ id: 'bad', position: 'x' }] })
  const first = await call('post', '/', {
    title: 'Root',
    owner_id: b,
    recurrence_rule: 'every 2 weeks',
    due_date: new Date().toISOString().slice(0, 10),
    due_time: '09:00',
    description: 'First',
  })
  const second = await call('post', '/', {
    title: 'Child',
    position: 2.5,
    parent_id: first.id,
    priority: 1,
    recurrence_rule: 'EVERY 1 DAY',
    due_date: '2024-02-29',
  })
  const other = await call('post', '/', { title: 'Private' }, b)
  for (const query of [
    {},
    { filter: 'today' },
    { filter: 'upcoming' },
    { parent_id: first.id },
    { completed: 'false', limit: '1', offset: '1' },
    { due_date: '2024-02-29' },
  ])
    await call('get', '/', {}, a, query)
  for (const method of ['get', 'put', 'delete'])
    await call(method, '/:id', { id: other.id, patch: { title: 'mine' } })
  await call('post', '/reorder', {
    tasks: [
      { id: other.id, position: 8 },
      { id: second.id, position: -1 },
    ],
  })
  await call('get', '/:id', { id: other.id }, b)
  for (const patch of [
    { is_completed: 'true' },
    { title: 'Renamed', priority: 4, is_completed: true, unexpected: true },
    { description: 'done' },
  ])
    await call('put', '/:id', { id: first.id, patch })
  await call('get', '/', {}, a, { completed: 'yes' })
  await call('get', '/', {}, a, { filter: 'upcoming' })
  await call('put', '/:id', { id: first.id, patch: { is_completed: false, due_date: null } })
  await call('get', '/', {})
  await call('delete', '/:id', { id: first.id })
  await call('get', '/:id', { id: first.id })
  await call('get', '/', {})
  console.log(JSON.stringify(entries))
} finally {
  await pool.end()
}
