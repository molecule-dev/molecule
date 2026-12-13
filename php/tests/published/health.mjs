import { bond } from '@molecule/api-bond'
import * as monitor from '@molecule/api-monitoring'
import { createProvider as monitoring } from '@molecule/api-monitoring-default'
import { createProvider as balancer } from '@molecule/api-upstream-balancer-default'
const output = { actions: [], core: [], runs: [] }
let clock = 0
const provider = balancer({ now: () => clock, failureCooldownMs: 100 })
const members = [
  { host: 'a', port: 80 },
  { host: 'b', port: 80 },
  { host: 'c', port: 80, draining: true },
]
const [a, b] = members
const call = (op, ...args) => {
  const item = { clock, op, args }
  try {
    item.result = provider[op](...args) ?? null
  } catch (e) {
    item.error = e.message
  }
  output.actions.push(item)
}
for (const method of ['pick', 'pickRetry']) {
  const prefix = method === 'pick' ? ['www'] : ['www', b]
  for (const list of [[], [a], members, members, members, [b, b]]) call(method, ...prefix, list)
}
call('reset')
for (const host of ['www', 'app', 'www']) call('pick', host, members)
call('noteFailure', a)
for (const time of [0, 99, 100]) {
  clock = time
  call('isSuspect', a)
  call('pick', 'www', members)
  call('pickRetry', 'app', b, members)
}
call('markDraining', 'b:80')
call('noteFailure', a)
for (const item of members) call('isDraining', item)
for (let i = 0; i < 4; i++) call('pick', 'www', members)
call('noteSuccess', a)
call('clearDraining', 'b:80')
call('isSuspect', a)
call('isDraining', b)
call('reset')
call('pick', 'www', members)
output.optional = monitor.getOptionalProvider()
try {
  monitor.getProvider()
} catch (e) {
  output.missing = e.message
}
const collect = async (check) =>
  output.core.push({ name: check.name, category: check.category, ...(await check.check()) })
for (const active of [false, true]) {
  if (active) {
    bond('database', { query: async () => 1 })
    bond('cache', { set: async () => {}, get: async () => 1, delete: async () => true })
  }
  for (const check of [
    monitor.createDatabaseCheck(),
    monitor.createCacheCheck(),
    monitor.createBondCheck('database'),
  ])
    await collect(check)
}
for (const status of [200, 403, 201]) {
  globalThis.fetch = async () => new Response('ok', { status })
  await collect(
    monitor.createHttpCheck('https://status.example.test', {
      expectedStatus: status === 201 ? 201 : undefined,
    }),
  )
}
const m = monitoring({ checkTimeoutMs: 20 })
monitor.setProvider(m)
output.before = monitor.getLatest()
const run = async () => {
  const report = await monitor.runAll()
  if (report !== monitor.getLatest()) throw new Error('stale snapshot')
  output.runs.push({ names: m.getRegisteredChecks(), report })
}
await run()
m.register(
  monitor.createCustomCheck('mail', async () => ({
    status: 'degraded',
    latencyMs: 5,
    message: 'slow',
  })),
)
m.register(
  monitor.createCustomCheck('worker', async () => {
    throw new Error('queue offline')
  }),
)
await run()
m.register(monitor.createCustomCheck('worker', async () => ({ status: 'operational' })))
await run()
output.removed = [m.deregister('mail'), m.deregister('mail')]
await run()
m.register(monitor.createCustomCheck('hang', () => new Promise(() => {})))
await run()
console.log(JSON.stringify(output))
