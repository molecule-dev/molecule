import * as db from '@molecule/api-database'
import * as sqlite from '@molecule/api-database-sqlite'
import { createProvider } from '@molecule/api-notification-center-database'
const pool = sqlite.createPool({ path: ':memory:' })
db.setPool(pool)
db.setStore(sqlite.createStore(pool))
const ddl = [
  'CREATE TABLE notifications (id TEXT PRIMARY KEY,user_id TEXT,type TEXT,title TEXT NOT NULL,body TEXT,read BOOLEAN,data TEXT,channels TEXT,created_at TEXT)',
  'CREATE TABLE notification_preferences (id TEXT PRIMARY KEY,user_id TEXT UNIQUE,email BOOLEAN,push BOOLEAN,sms BOOLEAN,channels TEXT)',
]
for (const sql of ddl) await db.query(sql)
const p = createProvider()
const notification = {
  title: 'Hello',
  body: 'world',
  type: 'comment',
  channels: ['email'],
  data: { id: 5 },
}
const events = []
const summarize = ({ id, createdAt, ...fields }) => ({
  ...fields,
  validDate: !Number.isNaN(createdAt.getTime()),
  uuid: /^[a-f0-9-]{36}$/.test(id),
})
const a = await p.send('alice', notification)
events.push(summarize(a))
const items = await p.sendBulk([
  { userId: 'alice', notification: { ...notification, type: 'other' } },
  { userId: 'bob', notification },
])
events.push(items.map(summarize))
events.push(
  await p.getUnreadCount('alice'),
  await p.markRead('bob', a.id),
  await p.delete('bob', a.id),
)
const page = await p.getAll('alice', { type: 'comment', read: false, limit: 10 })
events.push({ ...page, items: page.items.map(summarize) })
events.push(await p.markRead('alice', a.id), await p.getUnreadCount('alice'))
await p.markAllRead('alice')
events.push(
  await p.getUnreadCount('alice'),
  await p.getUnreadCount('bob'),
  await p.delete('alice', a.id),
)
events.push(await p.getPreferences('alice'))
await p.setPreferences('alice', { email: false, channels: { comment: true } })
await p.setPreferences('alice', { sms: true })
events.push(await p.getPreferences('alice'), await p.getPreferences('bob'))
try {
  await p.sendBulk([
    { userId: 'bob', notification },
    { userId: 'bob', notification: { ...notification, title: null } },
  ])
} catch {
  events.push('rollback')
}
events.push(await p.getUnreadCount('bob'))
console.log(JSON.stringify({ ddl, events, notification }))
await pool.end()
