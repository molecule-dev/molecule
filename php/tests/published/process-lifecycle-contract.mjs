import { bond, reset } from '@molecule/api-bond'
import {
  beginRequest,
  getProvider,
  hasProvider,
  inFlightRequests,
  isDraining,
  isLive,
  isReady,
  isWarm,
  registerDrainHook,
  registerLivenessCheck,
  registerReadinessCheck,
  registerShutdownHook,
  registerWarmupStep,
  resetRegistrationsForTests,
  runDrainHooks,
  runShutdownHooks,
  runWarmup,
  setProvider,
  startDraining,
} from '@molecule/api-process-lifecycle'
import {
  applyDrainingResponseHeaders,
  checkHealthcheckConsistency,
  createProcessLifecycleProvider,
  createWarmupGate,
  derivedFlipWaitMs,
  installGracefulShutdown,
  readLifecycleNumber,
  resolveFlipWaitMs,
  resolveLifecycleNumber,
} from '@molecule/api-process-lifecycle-express'

const catchMsg = (fn) => {
  try {
    fn()
    return null
  } catch (e) {
    return e.message
  }
}

const out = { core: {}, express: {} }

// --- PART 1: Core (@molecule/api-process-lifecycle) ---
resetRegistrationsForTests()
out.core.initialHas = hasProvider()
out.core.missingErr = catchMsg(() => getProvider())

// Register checks/hooks BEFORE setProvider
const cancelBefore = registerReadinessCheck({ name: 'cancelled-early', check: () => true })
cancelBefore()
registerReadinessCheck({ name: 'db', check: () => ({ ok: true, detail: 'connected' }) })
registerLivenessCheck({ name: 'loop', check: () => true })
const hookEvents = []
registerWarmupStep({
  name: 'preload',
  run: () => {
    hookEvents.push('warmup')
  },
})
registerDrainHook({
  name: 'checkpoint',
  run: (r) => {
    hookEvents.push(`drain:${r}`)
  },
})
registerShutdownHook({
  name: 'pool',
  run: () => {
    hookEvents.push('shutdown')
  },
})

let clock = 1000
const fakeNow = () => clock
const silentLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
const p = createProcessLifecycleProvider({
  now: fakeNow,
  consecutiveReadyPasses: 1,
  logger: silentLogger,
})
setProvider(p)
p.markReady()

const release = beginRequest()
const inFlightWhile = inFlightRequests()
release()
release() // idempotent

const warmReport = await runWarmup()
const readyReport = await isReady()
const liveReport = await isLive()
startDraining('SIGTERM')
const drainingNow = isDraining()
const drainReports = await runDrainHooks('SIGTERM')
const shutdownReport = await runShutdownHooks('SIGTERM')

out.core.summary = {
  hasAfter: hasProvider(),
  inFlightWhile,
  inFlightAfter: inFlightRequests(),
  isWarm: isWarm(),
  warmReport,
  readyReport,
  liveReport,
  drainingNow,
  drainReports,
  shutdownReport,
  hookEvents,
}

// --- PART 2: Express bond (@molecule/api-process-lifecycle-express) ---
let t = 5000
const now = () => t
const logs = []
const captureLogger = {
  info: (m) => logs.push(`info:${m}`),
  warn: (m) => logs.push(`warn:${m}`),
  error: (m) => logs.push(`error:${m}`),
  debug: () => {},
}

// WarmupGate standalone
const gate = createWarmupGate({ consecutivePasses: 2, now, logger: captureLogger })
gate.registerStep({ name: 'ok-step', run: () => {} })
gate.registerStep({
  name: 'fail-step',
  run: () => {
    throw new Error('preload boom')
  },
})
const preObserve = gate.observe(true)
const gateReport1 = await gate.run()
const gateReport2 = await gate.run() // idempotent
const obs1 = gate.observe(true)
const obs2 = gate.observe(true)
const obsFail = gate.observe(false)
const obsAfterFail1 = gate.observe(true)
const obsAfterFail2 = gate.observe(true)

out.express.warmupGate = {
  preObserve,
  settled: gate.isSettled(),
  gateReport1,
  sameReport: JSON.stringify(gateReport1) === JSON.stringify(gateReport2),
  observations: [obs1, obs2, obsFail, obsAfterFail1, obsAfterFail2],
}

// Lifecycle state machine + checks + hook ordering + error isolation
t = 10000
const lp = createProcessLifecycleProvider({ now, consecutiveReadyPasses: 2, logger: captureLogger })
const unregOld = lp.registerReadinessCheck({ name: 'cache', check: () => false })
lp.registerReadinessCheck({ name: 'cache', check: () => ({ ok: true, detail: 'warm' }) })
unregOld() // must NOT remove the replacement!
lp.registerReadinessCheck({
  name: 'optional-metrics',
  critical: false,
  check: () => {
    throw new Error('metrics offline')
  },
})
lp.registerLivenessCheck({ name: 'heartbeat', check: () => true })

const readyBeforeMark = await lp.isReady()
lp.markReady()
await lp.runWarmup()
const readyPass1 = await lp.isReady()
const readyPass2 = await lp.isReady()

lp.startDraining('SIGINT')
const readyDraining = await lp.isReady()
const liveDraining = await lp.isLive()

const order = []
lp.registerShutdownHook({
  name: 'second',
  order: 10,
  run: () => {
    order.push('second')
  },
})
lp.registerShutdownHook({
  name: 'first-a',
  order: 0,
  run: () => {
    order.push('first-a')
  },
})
lp.registerShutdownHook({
  name: 'first-b',
  order: 0,
  run: () => {
    order.push('first-b')
    throw new Error('close failed')
  },
})
lp.registerShutdownHook({
  name: 'last',
  order: 20,
  run: () => {
    order.push('last')
  },
})
const shut1 = await lp.runShutdownHooks('SIGINT')
const shut2 = await lp.runShutdownHooks('SIGTERM') // idempotent
const liveStopped = await lp.isLive()

out.express.lifecycle = {
  readyBeforeMark,
  readyPass1,
  readyPass2,
  readyDraining,
  liveDraining,
  order,
  shut1,
  shutSame: JSON.stringify(shut1) === JSON.stringify(shut2),
  liveStopped,
}

// Shutdown helpers & graceful stop sequence
bond('config', { get: (k) => (k === 'SHUTDOWN_TIMEOUT_MS' ? '15000' : undefined) })
out.express.helpers = {
  fromConfig: resolveLifecycleNumber('SHUTDOWN_TIMEOUT_MS', 25000),
  missingNum: readLifecycleNumber('UNSET_KEY_XYZ') ?? null,
  derived0: derivedFlipWaitMs({}),
  derived30s: derivedFlipWaitMs({ intervalMs: 30000, timeoutMs: 5000 }),
  resolvedExplicit: resolveFlipWaitMs({ flipWaitMs: 1234 }),
  resolvedDerived: resolveFlipWaitMs({ declaration: { intervalMs: 10000, timeoutMs: 2000 } }),
  mismatchWarn: checkHealthcheckConsistency({
    declaration: { intervalMs: 30000, timeoutMs: 5000 },
    flipWaitMs: 5000,
  }),
  mismatchOk: checkHealthcheckConsistency({
    declaration: { intervalMs: 10000, timeoutMs: 2000 },
    flipWaitMs: 25000,
  }),
}

const serverCalls = []
const exitCodes = []
const shutdownLp = createProcessLifecycleProvider({ now, logger: captureLogger })
shutdownLp.markReady()
shutdownLp.registerDrainHook({
  name: 'd1',
  run: (sig) => {
    serverCalls.push(`drain:${sig}`)
  },
})
shutdownLp.registerShutdownHook({
  name: 's1',
  run: () => {
    serverCalls.push('shutdown:s1')
  },
})
const gs = installGracefulShutdown({
  server: {
    close: (cb) => {
      serverCalls.push('server.close')
      cb?.()
    },
    closeIdleConnections: () => {
      serverCalls.push('server.closeIdle')
    },
    closeAllConnections: () => {
      serverCalls.push('server.closeAll')
    },
  },
  provider: shutdownLp,
  flipWaitMs: 0,
  drainTimeoutMs: 50,
  signals: [],
  exit: (code) => {
    exitCodes.push(code)
  },
  logger: captureLogger,
})
await gs.stop('SIGTERM')
await gs.stop('SIGTERM') // second signal exits 1
gs.uninstall()

// Draining response headers helper
const hdrs = {}
applyDrainingResponseHeaders(
  shutdownLp,
  {
    setHeader: (k, v) => {
      hdrs[k] = v
    },
  },
  { 'Fly-Replay': 'elsewhere=true' },
)

out.express.shutdown = { serverCalls, exitCodes, drainingHeaders: hdrs }

reset()
resetRegistrationsForTests()
process.stdout.write(JSON.stringify(out))
