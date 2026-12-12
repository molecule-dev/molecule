import * as channel from '@molecule/api-channel'
import * as wearable from '@molecule/api-wearable'
import * as notifications from '@molecule/api-notifications'
import { bond } from '@molecule/api-bond'
const logs = []
bond('logger', {
  warn: (msg) => logs.push(['warn', msg]),
  error: (msg) => logs.push(['error', msg]),
})
const error = (fn) => {
  try {
    fn()
  } catch (e) {
    return e.message
  }
  throw new Error('Expected missing provider')
}
const c = [
  channel.hasProvider(),
  channel.getProvider(),
  error(() => channel.requireProvider()),
  error(() => channel.requireProviderByName('sms')),
]
const w = [
  wearable.hasProvider('fit'),
  wearable.getOptionalProvider('fit'),
  error(() => wearable.getProvider('fit')),
]
for (const id of ['a', 'b', 'a']) {
  const provider = { id, version: c.length }
  channel.setProvider(id, provider)
  wearable.setProvider(id, provider)
  c.push(channel.hasProvider(id), channel.getProvider(), channel.requireProviderByName(id), [
    ...channel.getAllProviders(),
  ])
  w.push(wearable.hasProvider(id), wearable.getProvider(id), wearable.listProviders())
}
channel.setProvider({ id: 'c' })
c.push(channel.requireProvider(), channel.getProviderByName('a'))
const n = [
  notifications.hasProvider(),
  notifications.getProvider('ok'),
  await notifications.notifyAll({}),
]
notifications.setProvider('ok', { send: async ({ title }) => ({ success: true, id: title }) })
notifications.setProvider('bad', { send: async () => ({ success: false, error: 'no' }) })
notifications.setProvider('throw', {
  send: async () => {
    throw new Error('broken')
  },
})
const data = await notifications.notifyAll({ title: 'fixture' })
n.push(
  notifications.hasProvider(),
  [...notifications.getAllProviders().keys()],
  data.map(({ sentAt, ...rest }) => rest),
  logs,
)
process.stdout.write(JSON.stringify({ c, w, n }))
