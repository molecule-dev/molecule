import * as activity from '@molecule/api-activity'
import * as cache from '@molecule/api-cache'
import * as config from '@molecule/api-config'
import * as password from '@molecule/api-password'
import * as queue from '@molecule/api-queue'
import { bond } from '@molecule/api-bond'

const error = (fn) => {
  try {
    fn()
  } catch (e) {
    return e.message
  }
  throw new Error('Expected failure')
}
const result = {}
for (const [name, api] of Object.entries({ cache, config, password, queue })) {
  result[name] = [api.hasProvider(), error(api.getProvider)]
}
const values = {
  truth: 'YeS',
  zero: '0',
  hex: '0x10',
  decimal: ' 2.5e2 ',
  blank: ' ',
  object: '{"x":3}',
  invalid: 'oops',
}
const reader = {
  get: (k, d) => values[k] ?? d,
  getRequired: (k) => values[k],
  has: (k) => Object.hasOwn(values, k),
}
config.setProvider(reader)
result.config.push(
  config.hasProvider(),
  config.getProvider() === reader,
  config.getRequired('truth'),
  config.getString('absent', 'other'),
  config.has('zero'),
  error(() => config.validate([])),
)
for (const key of [...Object.keys(values), 'missing'])
  result.config.push([
    config.get(key),
    config.getNumber(key, -1),
    config.getBoolean(key, true),
    config.getJson(key, 'fallback'),
  ])
config.setProvider({
  ...reader,
  validate: (schema) => ({ valid: true, errors: [], warnings: [], schema }),
})
result.config.push(config.validate([{ key: 'name' }]))
const passwords = { hash: async (s, n) => String(n), compare: async (s, h) => s === h }
password.setProvider(passwords)
result.password.push(
  password.hasProvider(),
  password.getProvider() === passwords,
  await password.compare('a', 'a'),
  await password.compare('a', 'b'),
)
for (const value of ['0', '6', '11', '22', 'bad']) {
  process.env.SALT_ROUNDS = value
  result.password.push(await password.hash('example'))
}
result.password.push(await password.hash('example', 7))
const entries = new Map()
const basic = {
  get: async (k) => entries.get(k),
  set: async (k, v, o) => {
    entries.set(k, v)
    result.cache.push(o)
  },
  delete: async (k) => entries.delete(k),
  has: async (k) => entries.has(k),
}
cache.setProvider(basic)
result.cache.push(cache.hasProvider(), cache.getProvider() === basic)
const options = { ttl: 90, tags: ['test'] }
let calls = 0
await cache.set('x', 'value', options)
result.cache.push(
  await cache.get('x'),
  await cache.has('x'),
  await cache.del('x'),
  await cache.del('x'),
)
for (let i = 0; i < 2; i++)
  result.cache.push(await cache.getOrSet('x', async () => String(++calls), options))
cache.setProvider({ ...basic, getOrSet: async () => 'native' })
result.cache.push(calls, await cache.getOrSet('x', async () => 'wrong'))
const events = []
const provider = {
  queue: (name) => ({
    name,
    send: async (m) => {
      events.push([name, m])
      return 'sent'
    },
    receive: async (o) => {
      events.push([name, o])
      return [{ body: 42 }]
    },
    subscribe: (handler, o) => {
      events.push([name, o])
      handler({ body: 7 })
      return () => events.push('closed')
    },
  }),
}
queue.setProvider(provider)
result.queue.push(
  queue.hasProvider(),
  queue.getProvider() === provider,
  queue.queue('alpha').name,
  await queue.send('alpha', { body: 1 }),
  await queue.receive('beta', { maxMessages: 2 }),
)
queue.subscribe('gamma', (m) => events.push(m))()
result.queue.push(events)
const row = { id: '1', type: 'email', status: 'sent', timestamp: '2026-01-01T00:00:00Z' }
const records = []
result.activity = [activity.hasSink(), activity.getSink()]
await activity.record(row)
const sink = { record: async (event) => records.push(event.id) }
activity.setSink(sink)
await activity.record(row)
result.activity.push(activity.hasSink(), activity.getSink() === sink)
bond('logger', { warn: (message) => records.push(message) })
activity.setSink({
  record: async () => {
    throw new Error('fixture')
  },
})
await activity.record(row)
result.activity.push(records)
console.log(JSON.stringify(result))
