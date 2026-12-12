import { DatabaseSync } from 'node:sqlite'
import { createStore } from '@molecule/api-database-sqlite/store.js'
import { setPool, setStore } from '@molecule/api-database'
import { createProvider } from '@molecule/api-notification-center-database'
const db = new DatabaseSync(process.argv[2])
const pool = {
  async query(sql, args = []) {
    const stmt = db.prepare(sql)
    args = args.map((item) =>
      typeof item === 'boolean' ? Number(item) : item instanceof Date ? item.toISOString() : item,
    )
    if (!stmt.columns().length) return { rows: [], rowCount: stmt.run(...args).changes }
    const rows = stmt.all(...args)
    return { rows, rowCount: rows.length }
  },
}
setPool(pool)
setStore(createStore(pool))
const main = createProvider()
const seed = await main.getAll('java')
const initial = await main.getPreferences('java')
const batch = Array.from({ length: 45 }, (_, i) => ({
  userId: 'user' + (i % 3),
  notification: {
    type: i % 2 ? 'reply' : 'star',
    title: '🍒 ' + i,
    body: 'detail\n' + i,
    data: i % 4 ? { i, details: [true, null] } : undefined,
    channels: ['mail'],
  },
}))
const sent = await main.sendBulk(batch)
db.exec(
  "UPDATE notifications SET data='[1,2]' WHERE title='🍒 1';UPDATE notifications SET data='{' WHERE title='🍒 2';CREATE TABLE shadow AS SELECT * FROM notifications; CREATE TABLE prefs AS SELECT * FROM notification_preferences",
)
const api = createProvider({ tableName: 'shadow', preferencesTableName: 'prefs' })
const cases = []
for (let i = 0; i < 120; i++) {
  const user = 'user' + (i % 3),
    id = sent[(i * 7 + (i % 5 === 0 ? 1 : 0)) % 45].id
  const patch = [
    { email: false },
    { sms: true },
    { channels: { reply: false, star: true } },
    { push: false, channels: {} },
    { sms: false, email: true },
    {},
  ][(i + Math.floor(i / 6)) % 6]
  const opts = {
    type: [undefined, 'star', 'reply', 'unknown'][i % 4],
    read: [undefined, false, true][Math.floor(i / 3) % 3],
    offset: i % 7 ? i % 4 : undefined,
    limit: i % 5 ? 2 + (i % 8) : undefined,
  }
  const before = await api.getPreferences(user)
  await api.setPreferences(user, patch)
  const marked = await api.markRead(user, id)
  const deleted = i % 4 === 0 ? await api.delete(user, id) : undefined
  if (i % 29 === 0) await api.markAllRead(user)
  cases.push({
    user,
    id,
    patch,
    opts,
    before,
    after: await api.getPreferences(user),
    marked,
    deleted,
    all: i % 29 === 0,
    unread: await api.getUnreadCount(user),
    page: await api.getAll(user, opts),
  })
}
console.log(JSON.stringify({ initial, seed, sent, cases }))
db.close()
