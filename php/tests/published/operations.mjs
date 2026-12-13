import * as a from '@molecule/api-analytics'
import * as q from '@molecule/api-queue'
const calls = []
for (const core of [a, q]) {
  calls.push(core.hasProvider())
  try {
    core.getProvider()
  } catch (error) {
    calls.push(error.message)
  }
}
a.setProvider({})
await a.reset()
await a.flush()
try {
  await a.group('no')
} catch (error) {
  calls.push(error.message)
}
const provider = new Proxy(
  {},
  {
    get:
      (_, method) =>
      (...args) => {
        calls.push([method, args])
      },
  },
)
a.setProvider(provider)
calls.push(a.hasProvider(), a.getProvider() === provider)
await a.identify({ userId: '1' })
await a.track({ name: 'a' })
await a.page({ path: '/' })
await a.group('g', { size: 2 })
await a.reset()
await a.flush()
const sample = {
  bond: 'analytics',
  operation: 'test',
  error: 'bad'.repeat(200),
  detail: 'd'.repeat(501),
}
for (const error of [
  sample.error,
  'different',
  null,
  { name: 'Failed', id: 10 },
  new Error('broken'),
])
  a.trackBondFailure({ ...sample, error })
a.resetBondFailureThrottleForTests()
a.trackBondFailure(sample)
const queue = {
  send(message) {
    calls.push(message)
    return message.id
  },
  receive(options) {
    calls.push(options)
    return [{ id: 'm' }]
  },
  subscribe(handler, options) {
    calls.push(options)
    handler({ id: 'm' })
    return () => calls.push('stop')
  },
}
const queues = {
  queue(name) {
    calls.push(name)
    return queue
  },
}
q.setProvider(queues)
calls.push(q.hasProvider(), q.getProvider() === queues)
calls.push(q.queue('jobs') === queue)
calls.push(await q.send('jobs', { id: 'm', body: 'abc' }))
calls.push(await q.receive('jobs', { maxMessages: 2 }))
const stop = q.subscribe('jobs', (m) => calls.push(m.id), { visibilityTimeout: 5 })
stop()
process.stdout.write(JSON.stringify(calls))
