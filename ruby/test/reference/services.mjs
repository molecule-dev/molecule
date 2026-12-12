import * as config from '@molecule/api-config'
import * as cache from '@molecule/api-cache'
import * as emails from '@molecule/api-emails'
import * as activity from '@molecule/api-activity'
import * as bond from '@molecule/api-bond'

const result = {}
for (const [name, get] of [
  ['config', config.getProvider],
  ['cache', cache.getProvider],
  ['email', emails.getTransport],
]) {
  try {
    get()
  } catch (error) {
    result[name] = error.message
  }
}
const values = [
  'NO',
  'true',
  'YES',
  '1',
  '0',
  '0xff',
  '-8.5',
  '1.2e-7',
  '1_000',
  ' ',
  'not a number',
  '{"key":42}',
  '[1,2]',
  null,
]
config.setProvider({
  get: (key, fallback) => key ?? fallback,
  has: (key) => key !== null,
  getRequired: (key) => key,
  validate: (schema) => schema,
})
result.values = values.map((key) => [
  key,
  config.getString(key, 'missing'),
  config.getNumber(key, 42),
  config.getBoolean(key, true),
  config.getJson(key, 'missing'),
])
const map = new Map()
cache.setProvider({
  get: (key) => map.get(key),
  set: (key, value) => map.set(key, value),
  has: (key) => map.has(key),
  delete: (key) => map.delete(key),
})
await cache.set('false', false)
result.cacheTrace = [
  await cache.get('false'),
  await cache.has('false'),
  await cache.getOrSet('false', () => 42),
  await cache.del('false'),
  await cache.getOrSet('false', () => 42),
  await cache.get('false'),
]
result.deliveries = []
emails.setTransport({ sendMail: (msg) => result.deliveries.push(msg) })
await emails.sendMail({ subject: 'one' })
bond.bond('email', { sendMail: (msg) => result.deliveries.push({ ...msg, updated: true }) })
await emails.sendMail({ subject: 'two' })
result.activityTrace = [activity.hasSink(), activity.getSink()]
await activity.record({ id: 'ignored' })
activity.setSink({ record: (event) => result.activityTrace.push(event) })
result.activityTrace.push(activity.hasSink())
await activity.record({ id: 'collected' })
console.log(JSON.stringify(result))
