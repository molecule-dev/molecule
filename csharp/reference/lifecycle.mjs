import { bond, unbond } from '@molecule/api-bond'
import * as p from '@molecule/api-process-lifecycle'
import {
  DEFAULT_CONSECUTIVE_READY_PASSES,
  DEFAULT_WARMUP_TIMEOUT_MS,
  checkHealthcheckConsistency,
  createProcessLifecycleProvider,
  createWarmupGate,
  derivedFlipWaitMs,
  installGracefulShutdown,
  readLifecycleNumber,
  resolveFlipWaitMs,
  resolveHealthcheckDeclaration,
  resolveLifecycleNumber,
} from '@molecule/api-process-lifecycle-express'

const result = [p.hasProvider()]
try {
  p.getProvider()
} catch (e) {
  result.push(e.message)
}
const noop = () => {}
const logger = { info: noop, debug: noop, error: noop, warn: noop }
const make = () => createProcessLifecycleProvider({ logger, now: () => 123 })
const trace = []
const fail = () => {
  throw new Error('offline')
}
const slow = () => new Promise(() => {})
p.registerReadinessCheck({ name: 'cancel', check: fail })()
p.registerReadinessCheck({ name: 'db', check: () => true })
p.registerLivenessCheck({ name: 'cache', check: fail, critical: false })
p.registerWarmupStep({ name: 'assets', run: fail })
p.registerDrainHook({
  name: 'last',
  order: 10,
  run: (reason) => {
    trace.push(reason)
  },
})
p.registerShutdownHook({ name: 'second', order: 2, run: fail })
p.setProvider(make())
const remove = p.registerReadinessCheck({ name: 'disabled', check: fail })
const provider = make()
p.setProvider(provider)
remove()
remove()
p.registerDrainHook({ name: 'first', run: fail })
p.registerShutdownHook({
  name: 'first',
  run: () => {
    trace.push('shutdown')
  },
})
p.registerWarmupStep({ name: 'config', run: noop })
p.registerLivenessCheck({ name: 'optional', critical: false, check: slow, timeoutMs: 2 })
result.push(
  p.hasProvider(),
  p.getProvider() === provider,
  p.isWarm(),
  await p.isReady(),
  await p.isLive(),
)
provider.markReady()
result.push(await p.runWarmup(), p.isWarm(), await p.isReady(), await p.isReady())
const release = p.beginRequest()
const done = p.beginRequest()
release()
release()
result.push(p.inFlightRequests(), await provider.waitForRequestsToDrain(1))
const cancel = p.registerReadinessCheck({
  name: 'fail',
  check: () => ({ ok: false, detail: 'unavailable' }),
})
result.push(await p.isReady())
cancel()
result.push(await p.isReady(), await p.isReady())
p.startDraining('restart')
result.push(
  p.isDraining(),
  await p.isReady(),
  await p.runDrainHooks('drain'),
  await p.runDrainHooks('again'),
  await p.runShutdownHooks(),
  await p.runShutdownHooks('again'),
  await p.isLive(),
)
done()
result.push(await provider.waitForRequestsToDrain(1), trace)
p.resetRegistrationsForTests()
p.setProvider(make())
result.push(await p.isReady())

// 1. Hook timeouts & onHookError (drain + shutdown invoke onHookError; warmup does NOT)
const hookErrorCalls = []
const timeoutProvider = createProcessLifecycleProvider({
  logger,
  now: () => 50,
  defaultHookTimeoutMs: 15,
  defaultWarmupStepTimeoutMs: 15,
  onHookError: (name, err) =>
    hookErrorCalls.push({ name, message: err instanceof Error ? err.message : String(err) }),
})
timeoutProvider.registerWarmupStep({ name: 'warm-fail', run: fail })
timeoutProvider.registerWarmupStep({ name: 'warm-slow', run: slow, timeoutMs: 10 })
timeoutProvider.registerDrainHook({ name: 'drain-fail', run: fail, order: 1 })
timeoutProvider.registerDrainHook({ name: 'drain-slow', run: slow, order: 2, timeoutMs: 10 })
timeoutProvider.registerShutdownHook({ name: 'shut-fail', run: fail, order: 1 })
timeoutProvider.registerShutdownHook({ name: 'shut-slow', run: slow, order: 2, timeoutMs: 10 })
const hookTimeouts = {
  warmup: await timeoutProvider.runWarmup(),
  errorsAfterWarmup: [...hookErrorCalls],
  drain: await timeoutProvider.runDrainHooks('term'),
  errorsAfterDrain: [...hookErrorCalls],
  shutdown: await timeoutProvider.runShutdownHooks('term'),
  errorsAfterShutdown: [...hookErrorCalls],
}

// 2. WarmupGate standalone + generation guard on reset()
const warmupLogs = []
const gateLogger = {
  warn: (m) => warmupLogs.push(['warn', m]),
  error: (m) => warmupLogs.push(['error', m]),
}
const gate = createWarmupGate({ consecutivePasses: 3, now: () => 10, logger: gateLogger })
const warmupGateRes = {
  defaults: {
    timeoutMs: DEFAULT_WARMUP_TIMEOUT_MS,
    consecutivePasses: DEFAULT_CONSECUTIVE_READY_PASSES,
  },
  initialSettled: gate.isSettled(),
  observeBeforeSettled: gate.observe(true),
}
const unsubDropped = gate.registerStep({ name: 'dropped', run: fail })
unsubDropped()
gate.registerStep({ name: 'dup', run: fail })
gate.registerStep({ name: 'dup', run: noop })
let releaseGateStep
const pendingStep = new Promise((r) => {
  releaseGateStep = r
})
const pass1Promise = gate.run([{ name: 'pending', run: () => pendingStep }])
const samePromise = gate.run() === pass1Promise
gate.reset()
releaseGateStep()
const pass1Report = await pass1Promise
warmupGateRes.samePromise = samePromise
warmupGateRes.pass1Report = pass1Report
warmupGateRes.settledAfterStalePass = gate.isSettled()

const pass2Report = await gate.run(
  [
    { name: 'boom', run: fail },
    { name: 'hang', run: slow, timeoutMs: 10 },
  ],
  { timeoutMs: 25 },
)
warmupGateRes.pass2Report = pass2Report
warmupGateRes.settledAfterPass2 = gate.isSettled()
warmupGateRes.observeSequence = [
  gate.observe(true),
  gate.observe(true),
  gate.observe(false),
  gate.observe(true),
  gate.observe(true),
  gate.observe(true),
]
gate.reset()
warmupGateRes.afterReset = { settled: gate.isSettled(), observe: gate.observe(true) }
gate.markSettled()
warmupGateRes.afterMarkSettled = {
  settled: gate.isSettled(),
  observe1: gate.observe(true),
  observe2: gate.observe(true),
  observe3: gate.observe(true),
}
warmupGateRes.logs = warmupLogs

// 3. Shutdown config & healthcheck helpers
const envKeys = [
  'SHUTDOWN_TIMEOUT_MS',
  'SHUTDOWN_LB_FLIP_WAIT_MS',
  'LB_HEALTHCHECK_INTERVAL_MS',
  'LB_HEALTHCHECK_TIMEOUT_MS',
  'NODE_ENV',
]
function withEnv(vars, fn) {
  const prev = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]))
  for (const k of envKeys) delete process.env[k]
  for (const [k, v] of Object.entries(vars)) if (v !== undefined) process.env[k] = v
  try {
    return fn()
  } finally {
    unbond('config')
    for (const k of envKeys) {
      if (prev[k] === undefined) delete process.env[k]
      else process.env[k] = prev[k]
    }
  }
}

const configChecks = {}
withEnv({ SHUTDOWN_TIMEOUT_MS: '12000', NODE_ENV: 'development' }, () => {
  configChecks.envRead = readLifecycleNumber('SHUTDOWN_TIMEOUT_MS')
  configChecks.envResolve = resolveLifecycleNumber('SHUTDOWN_TIMEOUT_MS', 25000)
  configChecks.missingRead = readLifecycleNumber('SHUTDOWN_LB_FLIP_WAIT_MS') ?? null
  configChecks.missingResolve = resolveLifecycleNumber('SHUTDOWN_LB_FLIP_WAIT_MS', 999)
  bond('config', { get: (k) => (k === 'SHUTDOWN_TIMEOUT_MS' ? '3333' : undefined) })
  configChecks.bondedPrecedence = readLifecycleNumber('SHUTDOWN_TIMEOUT_MS')
  bond('config', {
    get: () => {
      throw new Error('broken config')
    },
  })
  configChecks.throwingConfigFallsBackToEnv = readLifecycleNumber('SHUTDOWN_TIMEOUT_MS')
})
withEnv({ SHUTDOWN_TIMEOUT_MS: '   ', SHUTDOWN_LB_FLIP_WAIT_MS: 'Infinity' }, () => {
  configChecks.whitespaceIgnored = readLifecycleNumber('SHUTDOWN_TIMEOUT_MS') ?? null
  configChecks.infinityIgnored = readLifecycleNumber('SHUTDOWN_LB_FLIP_WAIT_MS') ?? null
})
withEnv({ SHUTDOWN_LB_FLIP_WAIT_MS: '0' }, () => {
  configChecks.zeroPreserved = readLifecycleNumber('SHUTDOWN_LB_FLIP_WAIT_MS')
})

const healthcheckChecks = {
  emptyDecl: withEnv({}, () => resolveHealthcheckDeclaration()),
  intervalOnlyDecl: withEnv({ LB_HEALTHCHECK_INTERVAL_MS: '15000' }, () =>
    resolveHealthcheckDeclaration(),
  ),
  fullDecl: withEnv(
    { LB_HEALTHCHECK_INTERVAL_MS: '15000', LB_HEALTHCHECK_TIMEOUT_MS: '5000' },
    () => resolveHealthcheckDeclaration(),
  ),
  derivedEmpty: derivedFlipWaitMs({}),
  derivedIntervalOnly: derivedFlipWaitMs({ intervalMs: 15000 }),
  derivedFull: derivedFlipWaitMs({ intervalMs: 15000, timeoutMs: 5000 }),
  flipExplicitOption: withEnv({ SHUTDOWN_LB_FLIP_WAIT_MS: '9000', NODE_ENV: 'production' }, () =>
    resolveFlipWaitMs({ flipWaitMs: 0 }),
  ),
  flipExplicitEnv: withEnv(
    {
      SHUTDOWN_LB_FLIP_WAIT_MS: '9000',
      LB_HEALTHCHECK_INTERVAL_MS: '15000',
      NODE_ENV: 'production',
    },
    () => resolveFlipWaitMs(),
  ),
  flipDerived: withEnv(
    {
      LB_HEALTHCHECK_INTERVAL_MS: '15000',
      LB_HEALTHCHECK_TIMEOUT_MS: '2000',
      NODE_ENV: 'development',
    },
    () => resolveFlipWaitMs(),
  ),
  flipProdDefault: withEnv({ NODE_ENV: 'production' }, () => resolveFlipWaitMs()),
  flipDevDefault: withEnv({ NODE_ENV: 'development' }, () => resolveFlipWaitMs()),
  consistencyNoInterval: checkHealthcheckConsistency({ declaration: {}, flipWaitMs: 0 }),
  consistencyOk: checkHealthcheckConsistency({
    declaration: { intervalMs: 10000, timeoutMs: 2000 },
    flipWaitMs: 22000,
  }),
  consistencyMismatch: checkHealthcheckConsistency({
    declaration: { intervalMs: 10000, timeoutMs: 2000 },
    flipWaitMs: 5000,
  }),
}

// 4. installGracefulShutdown scenarios
const shutdownScenarios = {}

// 4a. Full 7-step happy path with flipWaitMs > 0 & failing drain hook (still runs flipWait & exits 0)
{
  const events = []
  const exits = []
  const warnings = []
  const sdProvider = createProcessLifecycleProvider({ logger, now: () => 10 })
  sdProvider.registerDrainHook({
    name: 'd1',
    run: (r) => {
      events.push(`drain:${r}:draining=${sdProvider.isDraining()}`)
      throw new Error('drain boom')
    },
  })
  sdProvider.registerShutdownHook({
    name: 's1',
    run: () => {
      events.push('shutdownHook')
    },
  })
  const server = {
    closeIdleConnections: () => events.push('closeIdle'),
    close: (cb) => {
      events.push('close')
      cb?.()
    },
    closeAllConnections: () => events.push('closeAll'),
  }
  const handle = withEnv(
    { LB_HEALTHCHECK_INTERVAL_MS: '1000', LB_HEALTHCHECK_TIMEOUT_MS: '500' },
    () =>
      installGracefulShutdown({
        server,
        provider: sdProvider,
        flipWaitMs: 15,
        drainTimeoutMs: 50,
        signals: [],
        exit: (code) => {
          exits.push(code)
          events.push(`exit:${code}`)
        },
        logger: {
          info: noop,
          debug: noop,
          error: noop,
          warn: (m) => warnings.push(m),
        },
      }),
  )
  await handle.stop('SIGTERM')
  handle.uninstall()
  shutdownScenarios.happy = {
    events,
    exits,
    state: sdProvider.state(),
    bootWarning: warnings[0] ?? null,
  }
}

// 4b. Drain timeout triggers closeAllConnections & second signal exits 1
{
  const events = []
  const exits = []
  const sdProvider = createProcessLifecycleProvider({ logger, now: () => 10 })
  const stuckRelease = sdProvider.beginRequest()
  let unblockDrain
  const drainGate = new Promise((r) => {
    unblockDrain = r
  })
  sdProvider.registerDrainHook({
    name: 'wait',
    run: () => drainGate,
  })
  sdProvider.registerShutdownHook({
    name: 's1',
    run: () => {
      events.push('shutdownHook')
    },
  })
  const server = {
    closeIdleConnections: () => events.push('closeIdle'),
    close: (cb) => {
      events.push('close')
      cb?.()
    },
    closeAllConnections: () => events.push('closeAll'),
  }
  const handle = withEnv({}, () =>
    installGracefulShutdown({
      server,
      provider: sdProvider,
      flipWaitMs: 0,
      drainTimeoutMs: 15,
      signals: [],
      exit: (code) => {
        exits.push(code)
        events.push(`exit:${code}`)
      },
      logger,
    }),
  )
  const firstStop = handle.stop('SIGTERM')
  await new Promise((r) => setTimeout(r, 5))
  await handle.stop('SIGINT')
  unblockDrain()
  await firstStop
  stuckRelease()
  handle.uninstall()
  shutdownScenarios.timeoutAndSecondSignal = {
    events,
    exits,
    state: sdProvider.state(),
  }
}

console.log(
  JSON.stringify({
    result,
    hookTimeouts,
    warmupGate: warmupGateRes,
    configChecks,
    healthcheckChecks,
    shutdownScenarios,
  }),
)
