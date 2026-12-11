import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modules, owner, nativeId] = process.argv.slice(2)
const url = new URL(process.env.MOLECULE_TEST_MYSQL_URL)
assert.match(url.pathname, /^\/rust-notification-[a-f0-9]{32}$/u)
url.searchParams.delete('ssl-mode')
const load = (name) => import(pathToFileURL(join(modules, '@molecule', name, 'dist', 'index.js')))
const { setPool, setStore } = await load('api-database')
const { createPool, createStore } = await load('api-database-mysql')
const { createProvider } = await load('api-notification-center-database')
const pool = createPool({ connectionString: url.href })
setPool(pool)
setStore(createStore(pool))
const provider = createProvider({
  tableName: 'rust_notifications',
  preferencesTableName: 'rust_notification_preferences',
})
try {
  const before = await provider.getAll(owner)
  assert.equal(before.total, 1)
  assert.equal(before.items[0].id, nativeId)
  assert.deepEqual(before.items[0].data, { source: 'rust-native' })
  assert.equal(await provider.markRead(owner, nativeId), true)
  assert.equal((await provider.getPreferences(owner)).push, false)
  await provider.setPreferences(owner, { email: false })
  const published = await provider.send(owner, {
    type: 'rust-published',
    title: 'rust-published-title',
    body: 'rust-published-body',
    data: { source: 'rust-published' },
    channels: ['inApp'],
  })
  assert.equal(await provider.getUnreadCount(owner), 1)
  process.stdout.write(JSON.stringify(published))
} finally {
  await pool.end()
}
