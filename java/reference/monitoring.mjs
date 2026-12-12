import { bond } from '@molecule/api-bond'
import * as api from '@molecule/api-monitoring'
import { createProvider } from '@molecule/api-monitoring-default'
import { strict as assert } from 'node:assert'
const RealDate = Date
const timestamp = '2025-01-02T03:04:05.000Z'
globalThis.Date = class extends RealDate {
  constructor(...args) {
    super(...(args.length ? args : [timestamp]))
  }
  static now() {
    return RealDate.parse(timestamp)
  }
}
const out = [api.hasProvider(), api.getOptionalProvider()],
  logs = []
try {
  api.getProvider()
} catch (e) {
  out.push(e.message)
}
bond(
  'logger',
  Object.fromEntries(
    ['warn', 'debug', 'info'].map((level) => [level, (...args) => logs.push([level, ...args])]),
  ),
)
const p = createProvider({ checkTimeoutMs: 100 })
api.setProvider(p)
out.push(
  api.hasProvider(),
  api.getProvider() === p,
  api.getOptionalProvider() === p,
  api.getLatest(),
  await api.runAll(),
)
for (const c of [
  api.createDatabaseCheck(),
  api.createCacheCheck(),
  api.createBondCheck('demo'),
  api.createCustomCheck('app', async () => ({ status: 'degraded', latencyMs: 78 })),
])
  p.register(c)
out.push(p.getRegisteredChecks(), await api.runAll(), await api.runAll())
const cache = new Map()
bond('database', { query: async (sql) => assert.equal(sql, 'SELECT 1') })
bond('cache', {
  set: async (k, v, o) => {
    assert.equal(o.ttl, 5)
    cache.set(k, v)
  },
  get: async (k) => cache.get(k),
  delete: async (k) => cache.delete(k),
})
bond('demo', {})
out.push(await api.runAll())
assert.equal(cache.size, 0)
p.register(api.createCustomCheck('app', async () => ({ status: 'operational' })))
out.push(await api.runAll())
p.register(
  api.createCustomCheck('app', async () => {
    throw Error('offline')
  }),
)
p.register(api.createCustomCheck('slow', async () => new Promise((r) => setTimeout(r, 200))))
out.push(
  await api.runAll(),
  api.getLatest(),
  p.deregister('app'),
  p.deregister('app'),
  p.getRegisteredChecks(),
)
if (process.argv[2])
  for (const options of [{}, { expectedStatus: 401 }, { degradedThresholdMs: -1 }]) {
    const c = api.createHttpCheck(process.argv[2], options)
    out.push([c.name, c.category, await c.check()])
  }
console.log(JSON.stringify({ out, logs }))
