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
const f = flags()
const n = notifications()
const out = { flags: [], messages: [] }
const call = async (method, ...args) => {
  const r = { method, args }
  try {
    r.result = await f[method](...args)
  } catch (e) {
    r.error = e.message
  }
  out.flags.push(r)
}
await call('getFlag', 'alpha')
await call('deleteFlag', 'absent')
await call('isEnabled', 'absent')
await call('setFlag', { name: 'zeta', enabled: false, description: 'paused' })
await call('setFlag', { name: 'alpha', enabled: true, percentage: 37 })
for (let i = 0; i < 64; i++) await call('isEnabled', 'alpha', { userId: 'abc📝-' + i })
await call('getAllFlags')
await call('evaluateForUser', 'u')
await call('evaluateForUser', 'u', ['alpha', 'absent'])
for (const [operator, value] of [
  ['eq', 3],
  ['neq', 3],
  ['gt', 3],
  ['lt', 3],
  ['in', [2, 3]],
  ['notIn', [2, 3]],
  ['other', 3],
]) {
  await call('setFlag', {
    name: 'alpha',
    enabled: true,
    rules: [{ attribute: 'value', operator, value }],
  })
  await call('isEnabled', 'alpha')
  for (const v of [2, 3, 4, '3', null])
    await call('isEnabled', 'alpha', { attributes: { value: v } })
}
await call('deleteFlag', 'alpha')
await call('deleteFlag', 'zeta')
const note = {
  type: 'welcome',
  title: 'Hi',
  body: 'Read me',
  data: { counter: 1 },
  channels: ['app'],
}
const msg = async (method, ...args) => {
  const result = await n[method](...args)
  out.messages.push({ method, args, result })
  return result
}
const first = await msg('send', 'a', note)
await msg('markRead', 'b', first.id)
await msg('delete', 'b', first.id)
await msg('getAll', 'a')
await msg('getUnreadCount', 'a')
await msg('markRead', 'a', first.id)
await msg('sendBulk', [])
await msg('sendBulk', [
  { userId: 'a', notification: { type: 'chat', title: 'two', body: 'hello' } },
  { userId: 'b', notification: note },
])
await msg('getAll', 'a', { read: false, limit: 1 })
await msg('getAll', 'a', { type: 'welcome', offset: 1 })
await msg('markAllRead', 'a')
await msg('getUnreadCount', 'a')
await msg('getUnreadCount', 'b')
await msg('delete', 'a', first.id)
await msg('delete', 'a', first.id)
await msg('getPreferences', 'a')
await msg('setPreferences', 'a', { email: false, channels: { news: true } })
await msg('setPreferences', 'a', { sms: true })
await msg('setPreferences', 'a', {})
await msg('getPreferences', 'a')
await msg('getPreferences', 'b')
console.log(JSON.stringify(out))
