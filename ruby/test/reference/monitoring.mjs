import * as api from '@molecule/api-monitoring'
import { createProvider } from '@molecule/api-monitoring-default'
import { bond } from '@molecule/api-bond'
const events = []
bond(
  'logger',
  Object.fromEntries(['warn', 'debug', 'info'].map((k) => [k, (m) => events.push([k, m])])),
)
let missing
try {
  api.getProvider()
} catch (e) {
  missing = e.message
}
const store = createProvider({ checkTimeoutMs: 30 })
api.setProvider(store)
const snapshots = []
async function snapshot() {
  const report = await api.runAll()
  if (report !== api.getLatest()) throw new Error('latest')
  const checks = Object.values(report.checks).map(({ checkedAt, latencyMs, ...fields }) => ({
    ...fields,
    timed: !isNaN(Date.parse(checkedAt)) && latencyMs >= 0,
  }))
  snapshots.push([report.status, checks])
}
await snapshot()
let state = 'degraded'
store.register(api.createCacheCheck())
store.register(api.createDatabaseCheck())
store.register(api.createBondCheck('cache'))
store.register(api.createCustomCheck('vendor', async () => ({ status: state })))
store.register(
  api.createCustomCheck('broken', async () => {
    throw new Error('broken')
  }),
)
store.register(api.createCustomCheck('slow', () => new Promise(() => {})))
const names = store.getRegisteredChecks()
await snapshot()
await snapshot()
const removed = ['broken', 'slow', 'none'].map((k) => store.deregister(k))
const calls = []
bond('database', { query: (sql) => calls.push(sql) })
bond(
  'cache',
  Object.fromEntries(
    ['set', 'get', 'delete'].map((k) => [k, (...args) => calls.push([k, ...args])]),
  ),
)
await snapshot()
state = 'operational'
await snapshot()
let now = 0
Date.now = () => now
globalThis.fetch = async () => {
  now += 15
  return { status: 204 }
}
const http = []
for (const options of [{}, { expectedStatus: 200 }, { degradedThresholdMs: 10 }]) {
  const check = api.createHttpCheck('https://api.example.test/ready', options)
  http.push([check.name, check.category, await check.check()])
}
console.log(JSON.stringify({ missing, snapshots, events, removed, names, calls, http }))
