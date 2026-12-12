import { DatabaseSync } from 'node:sqlite'
import { createStore } from '@molecule/api-database-sqlite'
import { setStore } from '@molecule/api-database'
import * as p from '@molecule/api-notifications-preferences'
const db = new DatabaseSync(':memory:')
db.exec(
  'CREATE TABLE notifications_preferences(userId TEXT PRIMARY KEY, preferences TEXT NOT NULL)',
)
setStore(
  createStore({
    async query(sql, values = []) {
      const stmt = db.prepare(sql)
      const args = values.map((v) => (typeof v === 'object' ? JSON.stringify(v) : v))
      if (!stmt.columns().length) return { rows: [], rowCount: stmt.run(...args).changes }
      const rows = stmt
        .all(...args)
        .map((row) =>
          row.preferences ? { ...row, preferences: JSON.parse(row.preferences) } : row,
        )
      return { rows, rowCount: rows.length }
    },
  }),
)
const rows = []
async function run(user, body) {
  const route = p.routes.find((r) => r.method === (body === undefined ? 'get' : 'put'))
  const row = { user, body, path: route.path, method: route.method, status: 200 }
  const res = {
    locals: { session: { userId: user } },
    status(n) {
      row.status = n
      return this
    },
    json(obj) {
      row.result = obj
    },
  }
  await p[route.handler + 'Handler']({ body }, res)
  if (user)
    row.channels = await Promise.all(
      ['email', 'sms', 'inApp', 'push'].map((c) => p.isEnabled(user, 'notes', c)),
    )
  rows.push(row)
}
await run(null)
await run(null, {})
await run('a')
for (const data of [
  {},
  { notes: { email: false } },
  { notes: { inApp: false }, other: { push: false } },
  { '': {} },
  { notes: [] },
  { notes: { unknown: true } },
  { notes: { email: 1 } },
  { notes: null },
  { notes: { sms: false } },
  { notes: { inApp: true } },
  { other: {} },
  [],
])
  await run('a', data)
await run('b')
await run('b', { notes: { push: false } })
await run('a')
console.log(JSON.stringify(rows))
