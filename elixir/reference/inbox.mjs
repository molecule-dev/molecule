import { DatabaseSync } from 'node:sqlite'
import { createStore } from '@molecule/api-database-sqlite'
import { setStore } from '@molecule/api-database'
import { createProvider as flags } from '@molecule/api-feature-flags-database'
import { createProvider as notifications } from '@molecule/api-notification-center-database'
const db = new DatabaseSync(':memory:')
db.exec(
  'CREATE TABLE feature_flags (id TEXT PRIMARY KEY, name TEXT UNIQUE, enabled INTEGER, description TEXT, rules TEXT, percentage REAL, created_at TEXT, updated_at TEXT); CREATE TABLE notifications (id TEXT PRIMARY KEY, user_id TEXT, type TEXT,title TEXT,body TEXT,read INTEGER,data TEXT,channels TEXT,created_at TEXT);CREATE TABLE notification_preferences(id TEXT PRIMARY KEY,user_id TEXT UNIQUE,email INTEGER,push INTEGER,sms INTEGER,channels TEXT)',
)
setStore(
  createStore({
    async query(sql, values = []) {
      const stmt = db.prepare(sql)
      const params = values.map((v) => (typeof v === 'boolean' ? Number(v) : v))
      if (stmt.columns().length) {
        const rows = stmt.all(...params)
        return { rows, rowCount: rows.length }
      }
      return { rows: [], rowCount: stmt.run(...params).changes }
    },
  }),
)
import { setProvider } from '@molecule/api-notification-center'
import * as p from '@molecule/api-resource-notification'
const inbox = notifications()
setProvider(inbox)
const [a, b] = process.argv.slice(2)
const message = { type: 'system', title: 'Test', body: 'Hello', data: { example: true } }
const sent = await inbox.send(a, message)
const rows = []
async function run(userId, name, input = {}, id = sent.id) {
  const route = p.routes.find((r) => r.handler === name)
  const row = {
    userId,
    path: route.path.replace(':id', id),
    method: route.method,
    input,
    status: 200,
  }
  const res = {
    locals: { session: { userId } },
    status(n) {
      row.status = n
      return this
    },
    json(obj) {
      row.result = obj
    },
    end() {},
  }
  await (p[name + 'Handler'] ?? p[name])({ body: input, query: input, params: { id } }, res)
  rows.push(row)
}
for (const route of p.routes) await run(null, route.handler)
await run(b, 'list')
await run(b, 'markRead')
await run(b, 'del')
await run(a, 'unreadCount')
for (const query of [
  {},
  { limit: '0', offset: '-1' },
  { limit: '9999', read: 'false' },
  { limit: 'oops', offset: 'Infinity' },
  { read: 'true' },
  { type: 'unknown' },
  { limit: '1.2', offset: '1.5' },
])
  await run(a, 'list', query)
await run(a, 'markRead')
await run(a, 'markAllRead')
await run(a, 'list', { read: 'true' })
await run(a, 'unreadCount')
await run(a, 'getPreferences')
await run(a, 'updatePreferences', { push: false, sms: true, channels: { system: false } })
await run(a, 'getPreferences')
await run(b, 'getPreferences')
await run(a, 'del')
await run(a, 'del')
await run(a, 'list')
console.log(JSON.stringify({ sent, rows }))
