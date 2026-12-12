import * as p from '@molecule/api-process-lifecycle'
import {
  createProcessLifecycleProvider,
  mountLifecycleRoutes,
} from '@molecule/api-process-lifecycle-express'
const rows = [p.hasProvider()]
try {
  p.getProvider()
} catch (e) {
  rows.push([e.message, e.cause.message])
}
const create = () =>
  createProcessLifecycleProvider({
    now: () => 1,
    logger: { warn() {}, info() {}, debug() {}, error() {} },
  })
const log = []
const reject = () => {
  throw Error('offline')
}
const hang = () => new Promise(() => {})
p.registerDrainHook({ name: 'second', run: (reason) => log.push(reason) })
p.registerDrainHook({ name: 'first', order: -1, run: reject })
p.registerShutdownHook({ name: 'end', run: () => log.push('stop') })
p.registerShutdownHook({ name: 'slow', order: -1, timeoutMs: 15, run: hang })
p.registerWarmupStep({ name: 'ok', run: () => {} })
p.registerWarmupStep({ name: 'fail', run: reject })
p.registerLivenessCheck({ name: 'optional', critical: false, check: reject })
p.registerReadinessCheck({ name: 'cancel', check: reject })()
p.registerReadinessCheck({ name: 'db', check: () => ({ ok: true, detail: 'ok' }) })
p.setProvider(create())
const old = p.registerReadinessCheck({ name: 'optional', critical: false, check: reject })
const provider = create()
p.setProvider(provider)
rows.push(p.hasProvider(), provider.state(), p.isWarm(), await p.isReady(), await p.isLive())
old()
old()
provider.markReady()
rows.push(await p.runWarmup(), p.isWarm(), await p.isReady(), await p.isReady())
const release = p.beginRequest()
const end = p.beginRequest()
release()
release()
rows.push(p.inFlightRequests(), await provider.waitForRequestsToDrain(1))
const remove = p.registerReadinessCheck({ name: 'late', timeoutMs: 15, check: hang })
rows.push(await p.isReady())
remove()
rows.push(await p.isReady(), await p.isReady())
p.startDraining('quit')
rows.push(
  await p.isReady(),
  p.isDraining(),
  await p.runDrainHooks('quit'),
  await p.runDrainHooks('again'),
  await p.runShutdownHooks(),
  await p.runShutdownHooks('again'),
  await p.isLive(),
)
end()
rows.push(await provider.waitForRequestsToDrain(10), log)
p.resetRegistrationsForTests()
const server = create()
p.setProvider(server)
server.markReady()
await p.runWarmup()
const routes = new Map()
mountLifecycleRoutes({ get: (url, fn) => routes.set(url, fn) }, server)
const http = []
for (const path of [
  '/health/ready',
  '/health/ready',
  '/health/live',
  '/health/ready',
  '/health/live',
]) {
  if (http.length === 3) p.startDraining('quit')
  if (http.length === 4) await p.runShutdownHooks()
  const row = { path }
  await routes.get(path)(
    {},
    {
      setHeader(k, v) {
        row[k] = v
      },
      status(code) {
        row.code = code
        return this
      },
      json(body) {
        row.body = body
      },
    },
  )
  http.push(row)
}
console.log(JSON.stringify({ rows, http }))
