import * as p from '@molecule/api-process-lifecycle'
import { createProcessLifecycleProvider } from '@molecule/api-process-lifecycle-express'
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
console.log(JSON.stringify(result))
