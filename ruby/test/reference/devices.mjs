import { handlers, resource, deviceService } from '@molecule/api-resource-device'
import { setStore } from '@molecule/api-database'
import { bond } from '@molecule/api-bond'
const session = { userId: 'owner', deviceId: 'second' }
const rows = ['first', 'second'].map((id) => ({ id, userId: 'owner' }))
const changes = [
  { name: 'Laptop', userId: 'another', id: 'other', bad: 1 },
  {
    pushPlatform: 'web',
    hasPushSubscription: true,
    pushSubscription: { endpoint: 'test', keys: { auth: 'a', p256dh: 'key', junk: 1 } },
  },
  { pushPlatform: 'apn', pushSubscription: { registrationId: 'id', extra: 42 } },
  {
    pushPlatform: 'fcm',
    pushSubscription: { registrationId: 'id', registrationType: 'FCM', extra: 42 },
  },
  { pushSubscription: null, hasPushSubscription: false },
  { pushSubscription: { other: true } },
  { pushSubscription: { keys: { auth: 'missing' } } },
  { name: null },
  { pushPlatform: 'bad' },
  { hasPushSubscription: 'yes' },
  { pushSubscription: false },
  {},
]
const calls = []
setStore({
  findMany: async (table, opts) => {
    calls.push(opts)
    return structuredClone(rows)
  },
  updateById: async () => ({ affected: 1 }),
  deleteById: async () => ({ affected: 1 }),
})
const updates = []
for (const body of changes) {
  const reply = await handlers.update(resource)({ params: { id: 'second' }, body })
  if (reply.body.props) delete reply.body.props.updatedAt
  updates.push([body, reply])
}
const query = await handlers.query(resource)(
  { query: { orderBy: 'createdAt', orderDirection: 'asc' } },
  { locals: { session } },
)
const push = handlers.pushPublicKey()
const keys = [await push()]
bond('push-notifications', { getPublicKey: () => undefined })
keys.push(await push())
bond('push-notifications', { getPublicKey: () => 'fallback', fetchPublicKey: async () => 'remote' })
keys.push(await push())
const revoked = []
const remove = deviceService.onRevoked((id) => revoked.push(id))
const deleted = await handlers.del(resource)({ params: { id: 'first' } })
remove()
console.log(JSON.stringify({ query, updates, keys, revoked, deleted }))
