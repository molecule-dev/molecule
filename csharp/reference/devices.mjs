import { text as readStdin } from 'node:stream/consumers'
import { handlers, resource, authorizers, deviceService } from '@molecule/api-resource-device'
import { setStore } from '@molecule/api-database'
import { bond } from '@molecule/api-bond'
const { devices, session } = JSON.parse(await readStdin(process.stdin))
let working = true
const analyticsEvents = []
bond('analytics', {
  identify: async () => {},
  track: async (event) => {
    analyticsEvents.push(event)
  },
  page: async () => {},
})
setStore({
  findById: (_, id) => devices.find((d) => d.id === id) ?? null,
  findOne: (_, where) =>
    devices.find((d) =>
      where.every(({ field, operator, value }) => operator === '=' && d[field] === value),
    ) ?? null,
  findMany: (_, { where, orderBy = [], limit = 500 }) => {
    if (!working) throw new Error('test failure')
    const filtered = devices.filter((d) =>
      where.every(({ field, operator, value }) =>
        operator === '='
          ? d[field] === value
          : operator === '>'
            ? d[field] > value
            : d[field] < value,
      ),
    )
    if (orderBy.length) {
      const { field, direction } = orderBy[0]
      filtered.sort((a, b) => (direction === 'asc' ? 1 : -1) * a[field].localeCompare(b[field]))
    }
    return structuredClone(filtered.slice(0, limit))
  },
  updateById: () => ({ affected: working ? 1 : 0 }),
  deleteById: () => ({ affected: working ? 1 : 0 }),
})
const rows = []
for (const query of [
  {},
  { orderBy: 'createdAt', orderDirection: 'asc' },
  { limit: '1' },
  { limit: '0' },
  { limit: '-1' },
  { limit: '1200' },
  { limit: 'foo' },
  { orderBy: 'name', orderDirection: 'x' },
  { before: { createdAt: '2035-01-01T00:00:00.000Z' } },
  { after: { updatedAt: '2035-01-01T00:00:00.000Z' } },
]) {
  rows.push({ query, ...(await handlers.query(resource)({ query }, { locals: { session } })) })
}
const updates = []
for (const body of [
  {},
  { id: 'other', userId: 'other', digest: 'discard' },
  { name: 'tablet' },
  { name: 3 },
  { name: null },
  [],
  { hasPushSubscription: true },
  { hasPushSubscription: 1 },
  ...['web', 'fcm', 'apn', 'other', '', null].map((pushPlatform) => ({ pushPlatform })),
  ...[
    null,
    false,
    {},
    [],
    { registrationId: 'a', registrationType: 'FCM' },
    { registrationId: 'a', registrationType: 'other', endpoint: 'x' },
    { endpoint: 'url', keys: { auth: 'a', p256dh: 'b', unknown: 1 } },
    { keys: { auth: 'x' } },
    { endpoint: 42 },
    { registrationId: 4 },
    { foo: 1 },
  ].map((pushSubscription) => ({ pushSubscription })),
]) {
  updates.push({
    input: body,
    ...(await handlers.update(resource)({ params: { id: session.deviceId }, body })),
  })
}
const push = []
for (const p of [
  null,
  { getPublicKey: () => undefined },
  {
    getPublicKey: () => undefined,
    fetchPublicKey: async () => {
      throw new Error('upstream unavailable')
    },
  },
  { getPublicKey: () => 'example-key', fetchPublicKey: async () => 'example-key' },
]) {
  if (p) bond('push-notifications', p)
  push.push(await handlers.pushPublicKey()())
}
let authErr
await authorizers.authUser(resource)(
  { params: { id: 'missing' } },
  { locals: { session } },
  (err) => {
    authErr = err
  },
)
const removed = await handlers.del(resource)({ params: { id: session.deviceId } })
const read = await handlers.read(resource)({}, { locals: { device: devices[0] } })
console.log(
  JSON.stringify({
    rows,
    updates,
    push,
    removed,
    read,
    authErr,
    hasService: typeof deviceService.onRevoked === 'function',
    analyticsNames: analyticsEvents.map((e) => [e.name, e.properties]),
  }),
)
