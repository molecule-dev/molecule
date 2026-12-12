import assert from 'node:assert/strict'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modules, owner, other, nativeId, customNativeId] = process.argv.slice(2)
const endpoint = process.env.MOLECULE_TEST_POSTGRESQL_URL
const path = process.env.MOLECULE_TEST_NOTIFICATION_SQLITE_FILE
assert.ok(Boolean(endpoint) !== Boolean(path))
if (endpoint) {
  assert.match(new URL(endpoint).pathname, /^\/rust-notification-[a-f0-9]{32}$/u)
} else {
  assert.equal(basename(path), 'rust-notification.sqlite')
}
const load = (name) => import(pathToFileURL(join(modules, '@molecule', name, 'dist', 'index.js')))
const { setPool, setStore } = await load('api-database')
const { createPool, createStore } = await load(
  endpoint ? 'api-database-postgresql' : 'api-database-sqlite',
)
const { createProvider } = await load('api-notification-center-database')
const pool = createPool(endpoint ? { connectionString: endpoint, max: 3 } : { path })
setPool(pool)
setStore(createStore(pool))
const provider = createProvider()
const notice = {
  type: 'rust-published-notice',
  title: 'rust-published-title',
  body: 'rust-published-body',
  data: { source: 'rust-published', nested: [false, null, 3] },
  channels: ['inApp'],
}

try {
  assert.deepEqual(await provider.sendBulk([]), [])
  const before = await provider.getAll(owner, { type: 'rust-native-notice', read: false })
  assert.equal(before.total, 1)
  assert.equal(before.items[0].id, nativeId)
  assert.deepEqual(before.items[0].data, { source: 'rust-native' })
  assert.equal(await provider.markRead(other, nativeId), false)
  assert.equal(await provider.delete(other, nativeId), false)
  assert.equal(await provider.markRead(owner, nativeId), true)
  const initial = await provider.getPreferences(owner)
  assert.deepEqual(initial, { email: true, push: true, sms: false, channels: {} })
  await provider.setPreferences(owner, { email: false, channels: { 'rust-reminders': true } })
  const [published, foreign] = await provider.sendBulk([
    { userId: owner, notification: notice },
    { userId: other, notification: { ...notice, type: 'rust-foreign-notice' } },
  ])
  assert.equal(await provider.getUnreadCount(owner), 1)
  assert.equal(await provider.getUnreadCount(other), 1)
  assert.equal(await provider.delete(owner, foreign.id), false)
  const page = await provider.getAll(owner, { limit: 1, offset: 0, read: false, type: notice.type })
  assert.deepEqual(page, { items: [published], total: 1, limit: 1, offset: 0 })
  const countOnly = await provider.getAll(owner, { limit: 0, offset: 17, read: false })
  assert.deepEqual(countOnly, { items: [], total: 1, limit: 0, offset: 17 })
  const custom = createProvider({
    tableName: 'rust_application_notifications',
    preferencesTableName: 'rust_application_preferences',
  })
  const customNative = await custom.getAll(owner)
  assert.equal(customNative.total, 1)
  assert.equal(customNative.items[0].id, customNativeId)
  assert.equal((await custom.getPreferences(owner)).push, false)
  await custom.setPreferences(owner, { email: false })
  const customPublished = await custom.send(owner, notice)
  assert.equal(await custom.getUnreadCount(owner), 2)
  process.stdout.write(JSON.stringify({ published, foreign, customPublished, countOnly }))
} finally {
  await pool.end()
}
