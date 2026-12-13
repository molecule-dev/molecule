import { text as readStdin } from 'node:stream/consumers'
import { handlers, resource, deviceService } from '@molecule/api-resource-device'
import { setStore } from '@molecule/api-database'
import { en } from '@molecule/api-locales-device'
import { simpleProvider } from '@molecule/api-i18n'
import { bond } from '@molecule/api-bond'
simpleProvider.addTranslations('en', en)
const { samples, rows, session } = JSON.parse(await readStdin(process.stdin))
const events = []
setStore({
  findMany: async () => structuredClone(rows),
  updateById: async () => ({ affected: 1 }),
  deleteById: async () => ({ affected: 1 }),
})
const params = { id: session.deviceId }
const query = await handlers.query(resource)({ query: {} }, { locals: { session } })
const read = handlers.read(resource)(
  {},
  { locals: { device: rows.find((d) => d.id === params.id) } },
)
const updates = []
for (const body of samples) updates.push(await handlers.update(resource)({ params, body }))
const stop = deviceService.onRevoked((id) => events.push(id))
const del = await handlers.del(resource)({ params })
stop()
await deviceService.delete(params.id)
const push = []
for (const p of [
  null,
  { getPublicKey: () => undefined },
  { getPublicKey: () => 'key' },
  { getPublicKey: () => 'key', fetchPublicKey: async () => 'hosted' },
]) {
  bond('push-notifications', p)
  push.push(await handlers.pushPublicKey(resource)({}))
}
process.stdout.write(JSON.stringify({ query, read, updates, events, del, push }))
