import * as api from '@molecule/api-analytics'
import { createHttpAnalyticsProvider } from '@molecule/api-analytics-http'
import assert from 'node:assert/strict'
const out = {}
assert(!api.hasProvider())
try {
  api.getProvider()
} catch (e) {
  out.missing = e.message
}
const calls = []
const provider = Object.fromEntries(
  ['identify', 'track', 'page', 'group', 'flush', 'reset'].map((op) => [
    op,
    async (...args) => {
      calls.push([op, ...args])
    },
  ]),
)
api.setProvider(provider)
assert(api.hasProvider() && api.getProvider() === provider)
await api.identify({ userId: 'demo' })
await api.page({ url: 'x' })
await api.track({ name: 'event' })
await api.group('group', { a: true })
await api.group('group')
await api.flush()
await api.reset()
out.calls = calls.splice(0)
let now = 10000
const real = Date.now
Date.now = () => now
const log = []
for (const [dt, error] of [
  [0, null],
  [1, null],
  [1, 'bad'],
  [1, 'another'],
  [2, { name: 'Oops' }],
  [29999, null],
  [30000, null],
  [30001, 'x'.repeat(510)],
]) {
  const args = { bond: 'example', operation: 'test', error, detail: 'd'.repeat(530) }
  log.push([(now = 10000 + dt), args])
  api.trackBondFailure(args)
}
api.resetBondFailureThrottleForTests()
Date.now = real
out.throttle = log
out.failures = calls.splice(0)
api.setProvider({
  track: async () => {
    throw Error('offline')
  },
})
await api.flush()
await api.reset()
try {
  await api.group('x')
} catch (e) {
  out.unsupported = e.message
}
await assert.rejects(api.track({ name: 'test' }), /offline/)
api.trackBondFailure({ bond: 'a', operation: 'test' })
const sent = []
globalThis.fetch = async (url, { method, headers, body }) => {
  const data = JSON.parse(body)
  assert.equal(method, 'POST')
  assert.equal(url, 'https://metrics.test/')
  assert.equal(headers['content-type'], 'application/json')
  assert.equal(new Date(data.sentAt).toISOString(), data.sentAt)
  delete data.sentAt
  sent.push(data)
  return new Response('', { status: sent.length === 2 ? 503 : 200 })
}
out.errors = []
api.setProvider(
  createHttpAnalyticsProvider({
    url: 'https://metrics.test/',
    onError: (e) => out.errors.push(e.message),
  }),
)
for (const [op, ...args] of out.calls) await api[op](...args)
await createHttpAnalyticsProvider({ url: '' }).track({ name: 'ignored' })
out.sent = sent
console.log(JSON.stringify(out))
