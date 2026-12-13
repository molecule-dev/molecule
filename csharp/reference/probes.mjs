import {
  applyDrainingResponseHeaders,
  createDrainHeaderMiddleware,
  createLifecycleMiddleware,
  createProcessLifecycleProvider,
  installExpressLifecycle,
  mountLifecycleRoutes,
} from '@molecule/api-process-lifecycle-express'
import * as core from '@molecule/api-process-lifecycle'

const provider = createProcessLifecycleProvider({ now: () => 1 })
const routes = new Map()
mountLifecycleRoutes({ get: (url, fn) => routes.set(url, fn) }, provider, {
  drainingResponseHeaders: () => ({ 'Retry-After': '5' }),
})
const middleware = createLifecycleMiddleware(provider)
const probes = []
async function request(path) {
  const headers = {}
  let code
  const res = {
    setHeader: (name, value) => (headers[name.toLowerCase()] = value),
    status(value) {
      code = value
      return this
    },
    json(body) {
      probes.push({ path, code, headers, body })
    },
  }
  middleware({ path }, res, () => {})
  await routes.get(path)({ path }, res)
}
await request('/health/live')
await request('/health/ready')
provider.markReady()
await provider.runWarmup()
await request('/health/ready')
await request('/health/ready')
provider.startDraining('stop')
await request('/health/ready')
await request('/health/live')
await provider.runShutdownHooks()
await request('/health/live')

// Modular middleware helpers: applyDrainingResponseHeaders & createDrainHeaderMiddleware
const helperChecks = {}
{
  const p = createProcessLifecycleProvider({ now: () => 1 })
  const headersBefore = {}
  applyDrainingResponseHeaders(
    p,
    { setHeader: (k, v) => (headersBefore[k.toLowerCase()] = v) },
    { 'X-Handoff': '1' },
  )
  const drainMw = createDrainHeaderMiddleware(p)
  const mwHeadersBefore = {}
  let nextBefore = false
  drainMw({}, { setHeader: (k, v) => (mwHeadersBefore[k.toLowerCase()] = v) }, () => {
    nextBefore = true
  })

  p.startDraining('term')
  const headersDraining = {}
  applyDrainingResponseHeaders(
    p,
    { setHeader: (k, v) => (headersDraining[k.toLowerCase()] = v) },
    { 'X-Handoff': '1' },
  )
  const mwHeadersDraining = {}
  let nextDraining = false
  drainMw({}, { setHeader: (k, v) => (mwHeadersDraining[k.toLowerCase()] = v) }, () => {
    nextDraining = true
  })
  helperChecks.applyBefore = headersBefore
  helperChecks.applyDraining = headersDraining
  helperChecks.mwBefore = { next: nextBefore, headers: mwHeadersBefore }
  helperChecks.mwDraining = { next: nextDraining, headers: mwHeadersDraining }
}

// Non-probe route tracking + Connection: close while draining
const trafficChecks = {}
{
  const p = createProcessLifecycleProvider({ now: () => 1 })
  const mw = createLifecycleMiddleware(p)
  const makeRes = () => {
    const headers = {}
    const listeners = {}
    return {
      headers,
      setHeader: (k, v) => (headers[k.toLowerCase()] = v),
      once: (ev, fn) => {
        listeners[ev] = fn
      },
      emit: (ev) => listeners[ev]?.(),
    }
  }
  const r1 = makeRes()
  let duringWork = -1
  mw({ path: '/api/work' }, r1, () => {
    duringWork = p.inFlightRequests()
  })
  const beforeFinish = p.inFlightRequests()
  r1.emit('finish')
  const afterFinish = p.inFlightRequests()

  p.startDraining('rolling')
  const r2 = makeRes()
  let duringDraining = -1
  mw({ path: '/api/work' }, r2, () => {
    duringDraining = p.inFlightRequests()
  })
  r2.emit('finish')

  trafficChecks.duringWork = duringWork
  trafficChecks.beforeFinish = beforeFinish
  trafficChecks.afterFinish = afterFinish
  trafficChecks.headersActive = r1.headers
  trafficChecks.duringDraining = duringDraining
  trafficChecks.headersDraining = r2.headers
  trafficChecks.afterDrainingFinish = p.inFlightRequests()
}

// installExpressLifecycle options: wireProvider: false, mountRoutes: false, attachServer + stop + uninstall
const installChecks = {}
{
  const existing = createProcessLifecycleProvider({ now: () => 1 })
  core.setProvider(existing)
  const custom = createProcessLifecycleProvider({ now: () => 1 })
  const used = []
  const mounted = []
  const fakeApp = {
    use: (fn) => used.push(typeof fn),
    get: (path) => mounted.push(path),
  }
  const exits = []
  const serverEvents = []
  const handle = installExpressLifecycle({
    app: fakeApp,
    provider: custom,
    wireProvider: false,
    mountRoutes: false,
    flipWaitMs: 0,
    drainTimeoutMs: 50,
    signals: [],
    exit: (code) => exits.push(code),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  })
  installChecks.keptExistingProvider = core.getProvider() === existing
  installChecks.mountedRoutes = mounted
  installChecks.usedCount = used.length
  handle.markReady()
  installChecks.stateAfterMarkReady = custom.state()
  handle.attachServer({
    close: (cb) => {
      serverEvents.push('close')
      cb?.()
    },
    closeIdleConnections: () => serverEvents.push('closeIdle'),
    closeAllConnections: () => serverEvents.push('closeAll'),
  })
  await handle.stop('SIGTERM')
  handle.uninstall()
  installChecks.serverEvents = serverEvents
  installChecks.exits = exits
  installChecks.finalState = custom.state()
}

console.log(JSON.stringify({ probes, helperChecks, trafficChecks, installChecks }))
