import * as api from '@molecule/api-process-lifecycle'
import {
  createProcessLifecycleProvider,
  mountLifecycleRoutes,
} from '@molecule/api-process-lifecycle-express'
let missing
try {
  api.getProvider()
} catch (e) {
  missing = e.message
}
const skipped = api.registerReadinessCheck({ name: 'cancel', check: () => false })
skipped()
api.registerReadinessCheck({
  name: 'cache',
  critical: false,
  check: () => ({ ok: false, detail: 'offline' }),
})
api.registerLivenessCheck({ name: 'application', check: () => true })
api.registerWarmupStep({ name: 'init', run: () => {} })
const events = []
for (const [name, order] of [
  ['last', 99],
  ['first', 1],
  ['second', 1],
])
  api.registerShutdownHook({ name, order, run: () => events.push(name) })
api.registerDrainHook({ name: 'drain', run: (reason) => events.push(reason) })
api.setProvider(createProcessLifecycleProvider())
const provider = createProcessLifecycleProvider()
api.setProvider(provider)
const routes = {}
mountLifecycleRoutes({ get: (url, fn) => (routes[url] = fn) }, provider)
async function probe(path) {
  const response = { headers: {} }
  await routes['/health/' + path](
    {},
    {
      status(code) {
        response.code = code
        return this
      },
      setHeader(k, v) {
        response.headers[k.toLowerCase()] = v
      },
      json(body) {
        response.body = body
      },
    },
  )
  return response
}
const cold = await api.isReady()
const warmup = await api.runWarmup()
provider.markReady()
const release = api.beginRequest()
const first = await probe('ready')
const ready = await probe('ready')
release()
release()
const live = await probe('live')
const cancel = api.registerReadinessCheck({ name: 'db', check: () => false })
const failed = await api.isReady()
cancel()
const timeout = api.registerLivenessCheck({
  name: 'slow',
  timeoutMs: 10,
  check: () => new Promise(() => {}),
})
const stalled = await api.isLive()
timeout()
api.startDraining('rolling')
const drain = await api.runDrainHooks('rolling')
await api.runDrainHooks('ignored')
const draining = await probe('ready')
const shutdown = await api.runShutdownHooks()
await api.runShutdownHooks()
const stopped = await probe('live')
const reports = {
  cold,
  warmup,
  first,
  ready,
  live,
  failed,
  stalled,
  drain,
  draining,
  shutdown,
  stopped,
  events,
}
console.log(
  JSON.stringify({ missing, reports }, (key, value) =>
    ['durationMs', 'uptimeMs'].includes(key) ? 0 : value,
  ),
)
