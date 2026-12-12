import { bond } from '@molecule/api-bond'
import * as api from '@molecule/api-monitoring'
import { createProvider } from '@molecule/api-monitoring-default'
const logs = [],
  history = [],
  calls = []
const Original = Date
const timestamp = 1800000015000
globalThis.Date = class extends Original {
  constructor(...args) {
    super(...(args.length ? args : [timestamp]))
  }
  static now() {
    return timestamp
  }
}
bond(
  'logger',
  Object.fromEntries(
    ['warn', 'debug', 'info', 'error'].map((level) => [
      level,
      (message) => logs.push([level, message]),
    ]),
  ),
)
const result = { logs, history, calls, initial: [api.hasProvider(), api.getOptionalProvider()] }
try {
  api.getProvider()
} catch (e) {
  result.initial.push(e.message)
}
const provider = createProvider({ checkTimeoutMs: 15 })
api.setProvider(provider)
async function run() {
  const health = await api.runAll()
  history.push([
    api.hasProvider(),
    api.getOptionalProvider() === provider,
    api.getLatest() === health,
    provider.getRegisteredChecks(),
    health,
  ])
}
await run()
provider.register(api.createDatabaseCheck())
provider.register(api.createCacheCheck())
provider.register(api.createBondCheck('cache'))
provider.register(api.createCustomCheck('edge', async () => ({ status: 'degraded', latencyMs: 5 })))
provider.register(api.createCustomCheck('timeout', () => new Promise(() => {})))
provider.register(
  api.createCustomCheck('exception', async () => {
    throw new Error('test failure')
  }),
)
await run()
await run()
result.removed = ['exception', 'exception', 'timeout'].map((n) => provider.deregister(n))
bond('database', { query: async (sql) => calls.push([sql]) })
bond('cache', {
  set: async (...a) => calls.push(a),
  get: async (k) => calls.push([k]),
  delete: async (k) => calls.push([k]),
})
await run()
provider.register(api.createCustomCheck('edge', async () => ({ status: 'operational' })))
await run()
result.http = []
for (const status of [200, 201, 204, 302, 404, 500]) {
  for (const expectedStatus of [undefined, 204, 404]) {
    globalThis.fetch = async () => new Response(null, { status })
    const check = api.createHttpCheck('https://probe.example/live', { expectedStatus })
    result.http.push({
      status,
      expectedStatus,
      name: check.name,
      category: check.category,
      output: await check.check(),
    })
  }
}
console.log(JSON.stringify(result))
