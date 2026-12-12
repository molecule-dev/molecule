import http from 'node:http'
import * as p from '@molecule/api-monitoring'
import { createProvider } from '@molecule/api-monitoring-default'
import { bond } from '@molecule/api-bond'
import assert from 'node:assert/strict'
const server = http.createServer((req, res) => {
  assert.equal(req.method, 'GET')
  setTimeout(
    () => res.writeHead(req.url === '/error' ? 503 : 204).end(),
    req.url === '/slow' ? 100 : 0,
  )
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const url = 'http://127.0.0.1:' + server.address().port
const logs = []
bond(
  'logger',
  Object.fromEntries(
    ['warn', 'debug', 'info'].map((level) => [level, (msg) => logs.push([level, msg])]),
  ),
)
const result = { url, checks: [], reports: [], logs }
try {
  p.getProvider()
} catch (e) {
  result.error = e.message
}
assert.equal(p.getOptionalProvider(), null)
assert.equal(p.hasProvider(), false)
const db = p.createDatabaseCheck(),
  cache = p.createCacheCheck(),
  check = p.createBondCheck('cache')
async function run(...checks) {
  for (const { name, category, check } of checks)
    result.checks.push({ name, category, ...(await check()) })
}
await run(db, cache, check)
const values = new Map()
bond('database', { query: async (sql) => assert.equal(sql, 'SELECT 1') })
bond('cache', {
  set: async (k, v, o) => {
    assert.equal(o.ttl, 5)
    values.set(k, v)
  },
  get: async (k) => values.get(k),
  delete: async (k) => values.delete(k),
})
await run(
  db,
  cache,
  check,
  p.createHttpCheck(url),
  p.createHttpCheck(url + '/error'),
  p.createHttpCheck(url + '/error', { expectedStatus: 503, name: 'custom', category: 'test' }),
  p.createHttpCheck(url + '/slow', { timeoutMs: 5 }),
  p.createHttpCheck(url + '/slow', { degradedThresholdMs: 1 }),
)
assert.equal(values.size, 0)
const provider = createProvider({ checkTimeoutMs: 50 })
p.setProvider(provider)
assert.equal(p.getProvider(), provider)
assert(p.hasProvider())
assert.equal(p.getLatest(), null)
async function report() {
  const row = await p.runAll()
  assert.deepEqual(p.getLatest(), row)
  result.reports.push(row)
}
await report()
const custom = (name, fn) => provider.register(p.createCustomCheck(name, fn))
custom('alpha', async () => ({ status: 'operational' }))
custom('beta', async () => {
  throw Error('offline')
})
custom('gamma', async () => new Promise(() => {}))
custom('alpha', async () => ({ status: 'degraded', latencyMs: 73 }))
result.registered = provider.getRegisteredChecks()
await report()
await report()
result.deleted = ['beta', 'gamma', 'gamma'].map((name) => provider.deregister(name))
await report()
custom('alpha', async () => ({ status: 'operational' }))
await report()
console.log(JSON.stringify(result))
process.stdin.once('data', () => {
  server.closeAllConnections()
  server.close()
  process.exit()
})
process.stdin.once('end', () => process.exit())
