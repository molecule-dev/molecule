import { handlers, resource } from '@molecule/api-resource-device'
import { setStore } from '@molecule/api-database'
import { bond } from '@molecule/api-bond'
import { readFileSync } from 'node:fs'
const { devices, session } = JSON.parse(readFileSync(0, 'utf8'))
let working = true
setStore({
  findMany: (_, { where, orderBy, limit }) => {
    if (!working) throw new Error('test failure')
    const { field, direction } = orderBy[0]
    return structuredClone(
      devices
        .filter((d) =>
          where.every(({ field, operator, value }) =>
            operator === '='
              ? d[field] === value
              : operator === '>'
                ? d[field] > value
                : d[field] < value,
          ),
        )
        .sort((a, b) => (direction === 'asc' ? 1 : -1) * a[field].localeCompare(b[field]))
        .slice(0, limit),
    )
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
for (const p of [null, { getPublicKey: () => undefined }, { getPublicKey: () => 'example-key' }]) {
  if (p) bond('push-notifications', p)
  push.push(await handlers.pushPublicKey()())
}
const removed = await handlers.del(resource)({ params: { id: session.deviceId } })
const read = await handlers.read(resource)({}, { locals: { device: devices[0] } })
console.log(JSON.stringify({ rows, updates, push, removed, read }))
