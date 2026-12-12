import { setPool, setStore } from '@molecule/api-database'
import { createPool, createStore } from '@molecule/api-database-sqlite'
import { createProvider } from '@molecule/api-notification-center-database'
import { setProvider } from '@molecule/api-notification-center'
import * as api from '@molecule/api-resource-notification'
import * as prefs from '@molecule/api-notifications-preferences'
const pool = createPool({ path: ':memory:' })
setPool(pool)
const store = createStore(pool)
setStore(store)
const provider = createProvider()
setProvider(provider)
const a = '11111111-1234-4234-8234-111111111111',
  b = '22222222-1234-4234-8234-222222222222'
const out = { api: [], prefs: [] }
try {
  await pool.query(
    'CREATE TABLE notifications(id TEXT PRIMARY KEY,user_id TEXT,type TEXT,title TEXT,body TEXT,read INTEGER,data TEXT,channels TEXT,created_at TEXT)',
  )
  await pool.query(
    'CREATE TABLE notification_preferences(id TEXT PRIMARY KEY,user_id TEXT UNIQUE,email INTEGER,push INTEGER,sms INTEGER,channels TEXT)',
  )
  const input = [a, a, b].map((userId, i) => ({
    userId,
    notification: {
      type: i ? 'follow' : 'post',
      title: 'title ' + i,
      body: 'こんにちは',
      ...(!i ? { data: { owner: a }, channels: ['push'] } : {}),
    },
  }))
  const rows = await provider.sendBulk(input)
  for (const [i, row] of rows.entries())
    await pool.query('UPDATE notifications SET created_at=$1 WHERE id=$2', [
      new Date(1700000000000 + i).toISOString(),
      row.id,
    ])
  out.input = input
  out.rows = rows
  const invoke =
    (group, mod) =>
    async (name, method, path, who = a, body = {}, query = {}, params = {}) => {
      const item = { method, path, who, body, query, status: 200, response: null }
      const res = {
        locals: { session: who ? { userId: who } : undefined },
        status(n) {
          item.status = n
          return this
        },
        json(json) {
          item.response = json
        },
        end() {},
      }
      await mod[name]({ params, body, query }, res)
      out[group].push(item)
    }
  const run = invoke('api', api)
  const id = rows[0].id
  for (const who of [null, a, b]) await run('list', 'get', 'notifications', who)
  for (const query of [
    { limit: '501', offset: '-5' },
    { limit: '-4', offset: '1.7' },
    { type: 'post' },
    { read: 'true' },
    { read: 'false' },
  ])
    await run('list', 'get', 'notifications', a, {}, query)
  for (const who of [b, a, a])
    await run('markReadHandler', 'post', 'notifications/' + id + '/read', who, {}, {}, { id })
  await run('unreadCount', 'get', 'notifications/unread-count')
  await run('markAllReadHandler', 'post', 'notifications/read-all')
  await run('list', 'get', 'notifications')
  for (const who of [b, a, a])
    await run('del', 'delete', 'notifications/' + id, who, {}, {}, { id })
  for (const body of [
    null,
    { push: false, channels: { news: true } },
    { email: false, sms: true },
    { other: 'x' },
  ]) {
    if (body) await run('updatePreferencesHandler', 'put', 'notifications/preferences', a, body)
    await run('getPreferencesHandler', 'get', 'notifications/preferences')
  }
  await run('getPreferencesHandler', 'get', 'notifications/preferences', b)
  out.empty = await provider.sendBulk([])
  out.count = await provider.getUnreadCount(b)
  out.filtered = await provider.getAll(a, { read: true })
  await pool.query(
    'CREATE TABLE notifications_preferences(id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))), userId TEXT UNIQUE, preferences TEXT)',
  )
  // The typed preferences contract assumes a JSON column, as on PostgreSQL. SQLite returns text.
  setStore({
    ...store,
    async findOne(...args) {
      const row = await store.findOne(...args)
      return row ? { ...row, preferences: JSON.parse(row.preferences) } : row
    },
  })
  const p = invoke('prefs', prefs)
  const path = 'me/notification-preferences'
  for (const who of [null, a]) await p('getPreferencesHandler', 'get', path, who)
  for (const body of [
    { x: { invalid: true } },
    { x: { push: 1 } },
    { x: [] },
    { '': {} },
    { post: { email: false } },
    { post: { sms: false }, comment: { inApp: false } },
  ])
    await p('updatePreferencesHandler', 'put', path, a, body)
  for (const who of [a, b]) await p('getPreferencesHandler', 'get', path, who)
  out.enabled = await Promise.all(
    ['post', 'comment', 'other'].map((type) => prefs.isEnabled(a, type, 'email')),
  )
  console.log(JSON.stringify(out))
} finally {
  await pool.end()
}
