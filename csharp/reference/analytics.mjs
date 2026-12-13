import { bond, getAnalytics, unbond } from '@molecule/api-bond'
import * as api from '@molecule/api-analytics'
import { createHttpAnalyticsProvider } from '@molecule/api-analytics-http'
import http from 'node:http'
import { once } from 'node:events'
import { json } from 'node:stream/consumers'
import assert from 'node:assert/strict'
const calls = []
const forward = getAnalytics()
const user = { userId: 'id', email: 'dev@example.invalid' },
  item = { name: 'play', anonymousId: 'anon' },
  page = { path: '/' }
const run = async (target) => {
  await target.identify(user)
  await target.track(item)
  await target.page(page)
}
await run(forward)
calls.push(api.hasProvider())
assert.throws(api.getProvider, (e) => {
  calls.push(e.message)
  return true
})
// Minimal IAnalyticsEvents-only provider bonded directly through @molecule/api-bond
bond('analytics', {
  identify: async (u) => calls.push(['minimal-identify', u]),
  track: async (e) => calls.push(['minimal-track', e]),
  page: async (p) => calls.push(['minimal-page', p]),
})
await run(forward)
unbond('analytics')
const basic = {
  identify: (u) => calls.push(['identify', u]),
  track: (e) => calls.push(['track', e]),
  page: (p) => calls.push(['page', p]),
}
api.setProvider(basic)
assert.equal(api.getProvider(), basic)
calls.push(api.hasProvider())
await run(api)
await run(forward)
await api.reset()
await api.flush()
await assert.rejects(api.group('a'), (e) => {
  calls.push(e.message)
  return true
})
api.setProvider({
  ...basic,
  reset: () => calls.push('reset'),
  flush: () => calls.push('flush'),
  group: (id, traits) => calls.push([id, traits]),
})
await api.reset()
await api.flush()
await api.group('group', { key: 1 })
const report = (error) =>
  api.trackBondFailure({ error, bond: 'demo', operation: 'call', detail: 'x'.repeat(503) })
for (const error of ['a', 'b', { name: 'Bad' }, undefined, 'z'.repeat(600)]) report(error)
api.resetBondFailureThrottleForTests()
report('z'.repeat(600))
const server = http.createServer(async (req, res) => {
  assert.equal(req.method, 'POST')
  const { sentAt, ...payload } = await json(req)
  assert.match(sentAt, /Z$/)
  calls.push(payload)
  res.writeHead(payload.kind === 'group' ? 503 : 200)
  res.end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const provider = createHttpAnalyticsProvider({
    url: 'http://127.0.0.1:' + server.address().port,
    onError: (e) => calls.push(e.message),
  })
  api.setProvider(provider)
  await run(api)
  await api.group('g')
  await run(createHttpAnalyticsProvider({ url: '' }))
  unbond('analytics')
  await run(forward)
  calls.push(api.hasProvider())
} finally {
  server.close()
}
console.log(JSON.stringify(calls))
