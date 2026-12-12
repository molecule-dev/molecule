import { DatabaseSync } from 'node:sqlite'
import { createStore } from '@molecule/api-database-sqlite'
import { setStore } from '@molecule/api-database'
import { bond, unbond } from '@molecule/api-bond'
import { setProvider as i18n, createSimpleI18nProvider } from '@molecule/api-i18n'
import * as D from '@molecule/api-resource-device'
import { en } from '@molecule/api-locales-device'
const language = createSimpleI18nProvider()
language.addTranslations('en', en)
i18n(language)
const db = new DatabaseSync(':memory:')
db.exec(
  'CREATE TABLE devices(id TEXT PRIMARY KEY,userId TEXT,name TEXT,createdAt TEXT,updatedAt TEXT,pushPlatform TEXT,pushSubscription TEXT,hasPushSubscription INTEGER)',
)
setStore(
  createStore({
    async query(sql, values = []) {
      const stmt = db.prepare(sql)
      const args = values.map((v) =>
        v && typeof v === 'object' ? JSON.stringify(v) : typeof v === 'boolean' ? Number(v) : v,
      )
      if (!stmt.columns().length) return { rows: [], rowCount: stmt.run(...args).changes }
      const rows = stmt.all(...args).map((row) => {
        if (row.pushSubscription) row.pushSubscription = JSON.parse(row.pushSubscription)
        if (row.hasPushSubscription != null) row.hasPushSubscription = !!row.hasPushSubscription
        return row
      })
      return { rows, rowCount: rows.length }
    },
  }),
)
const [userId] = process.argv.slice(2)
const service = D.deviceService
const revocations = []
const off = service.onRevoked((id) => revocations.push(id))
const deviceId = await service.createOrUpdate(userId, 'Browser')
const existing = await service.createOrUpdate(userId, 'Browser')
await new Promise((r) => setTimeout(r, 5))
const other = await service.createOrUpdate(userId, 'Other')
const rows = []
async function run(name, input = {}, id = deviceId) {
  const route = D.routes.find((r) => r.handler === name)
  const locals = { session: { deviceId, userId } }
  const req = { params: { id }, body: input, query: input }
  if (['read', 'del', 'update'].includes(name))
    await D.authorizers.authUser(D.resource)(req, { locals }, () => {})
  const result = await D.handlers[name](D.resource)(req, { locals })
  rows.push({ input, method: route.method, path: route.path.replace(':id', id), ...result })
}
await run('pushPublicKey')
bond('push-notifications', { getPublicKey: () => undefined })
await run('pushPublicKey')
bond('push-notifications', { getPublicKey: () => 'fixture-key' })
await run('pushPublicKey')
unbond('push-notifications')
await run('query')
await run('query', { before: { createdAt: '2000-01-01T00:00:00.000Z' } })
await run('query', { after: { updatedAt: '2100-01-01T00:00:00.000Z' } })
await run('query', { orderBy: 'createdAt', orderDirection: 'asc', limit: '1' })
await run('read')
for (const input of [
  { name: 3 },
  { hasPushSubscription: 'yes' },
  { pushPlatform: 'ios' },
  { pushSubscription: 'token' },
  { pushSubscription: { keys: { auth: 'a' } } },
  { name: 'Updated', userId: 'ignored' },
  {
    pushSubscription: { registrationId: 'test', registrationType: 'FCM' },
    pushPlatform: 'fcm',
    hasPushSubscription: true,
  },
  { pushSubscription: { registrationId: 'test', registrationType: 'APN' } },
  { pushSubscription: { endpoint: 'test', keys: { auth: 'a', p256dh: 'b', unknown: 1 } } },
  { pushSubscription: null, hasPushSubscription: false },
]) {
  await run('update', input)
  await run('read')
}
await run('del', {}, other)
await run('query')
const exists = [await service.exists(deviceId), await service.exists(other)]
await service.deleteOthersByUserId(userId, deviceId)
await service.deleteByUserId(userId)
off()
console.log(JSON.stringify({ deviceId, existing, other, rows, exists, revocations }))
