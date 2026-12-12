import * as core from '@molecule/api-process-lifecycle'
const trace = []
const snake = (name) => name.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase())
const types = [
  'registerReadinessCheck',
  'registerLivenessCheck',
  'registerShutdownHook',
  'registerWarmupStep',
  'registerDrainHook',
]
const calls = [
  'isReady',
  'isLive',
  'isDraining',
  'startDraining',
  'beginRequest',
  'inFlightRequests',
  'runShutdownHooks',
  'runWarmup',
  'isWarm',
  'runDrainHooks',
]
function provider(id) {
  const p = {}
  for (const name of types)
    p[name] = (item) => {
      trace.push([id, snake(name), item])
      return () => trace.push([id, 'remove', snake(name), item])
    }
  for (const name of calls)
    p[name] = (...args) => {
      const given = args.filter((x) => x !== undefined)
      trace.push(['call', snake(name), ...given])
      return [id, snake(name), ...given]
    }
  return p
}
trace.push(core.hasProvider())
try {
  core.getProvider()
} catch (e) {
  trace.push(e.message)
}
const cancelled = core.registerDrainHook('cancelled')
cancelled()
const early = types
  .slice()
  .reverse()
  .map((name) => core[name]('early'))
core.setProvider(provider(1))
trace.push(core.hasProvider())
const late = types.map((name) => core[name]('late'))
early[0]()
early[0]()
core.setProvider(provider(2))
for (const name of calls)
  trace.push(
    await core[name](
      ...(['startDraining', 'runShutdownHooks', 'runDrainHooks'].includes(name)
        ? ['shutdown']
        : []),
    ),
  )
for (const cancel of [...early, ...late]) cancel()
core.setProvider(provider(3))
core.registerWarmupStep('before reset')
core.resetRegistrationsForTests()
core.setProvider(provider(4))
console.log(JSON.stringify(trace))
