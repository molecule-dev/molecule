import * as bond from '@molecule/api-bond'
import * as analytics from '@molecule/api-analytics'
import * as core from '@molecule/api-logger'
const logs = []
const levels = ['trace', 'debug', 'info', 'warn', 'error']
const log = bond.getLogger()
const emit = (logger) => levels.forEach((level) => logger[level]('line', 3))
for (const level of levels) console[level] = (...args) => logs.push([level, ...args])
console.log = console.debug
const consoleBond = await import('@molecule/api-logger-console')
const scoped = await import('@molecule/api-logger-loglevel')
logs.push(core.getLevel(), core.hasLogger(), consoleBond.provider === consoleBond.consoleLogger)
emit(log)
emit(consoleBond.provider)
core.setLogger(
  Object.fromEntries(
    levels.map((level) => [level, (...args) => logs.push(['bond', level, ...args])]),
  ),
)
logs.push(core.hasLogger())
for (const level of [...levels, 'silent']) {
  core.setLevel(level)
  logs.push(core.getLevel())
  emit(core.logger)
  scoped.setLevel(level)
  logs.push(scoped.getLevel())
  emit(scoped.provider)
}
emit(log)
core.resetLogger()
logs.push(core.hasLogger(), bond.isBonded('logger'))
const first = scoped.createLogger({ name: 'one', level: 'warn' })
const second = scoped.createLogger({ name: 'two' })
emit(first)
emit(second)
scoped.createLogger({ name: 'one', level: 'error' })
emit(first)
const events = []
const proxy = bond.getAnalytics()
const event = { name: 'started' }
await proxy.track(event)
events.push(analytics.hasProvider())
try {
  analytics.getProvider()
} catch (e) {
  events.push(e.message)
}
const sink = {
  identify: (u) => events.push(u.userId),
  track: (e) => events.push([e.name, e.properties ?? null]),
  page: (p) => events.push(p.path),
}
analytics.setProvider(sink)
events.push(analytics.getProvider() === sink, analytics.hasProvider())
await proxy.track(event)
await analytics.identify({ userId: 'abc' })
await analytics.page({ path: '/home' })
await analytics.reset()
await analytics.flush()
try {
  await analytics.group('team')
} catch (e) {
  events.push(e.message)
}
analytics.setProvider({
  ...sink,
  group: (id, traits) => events.push([id, traits]),
  reset: () => events.push('reset'),
  flush: () => events.push('flush'),
})
await analytics.group('team', { name: 'staff' })
await analytics.reset()
await analytics.flush()
const report = (error) =>
  analytics.trackBondFailure({ bond: 'cache', operation: 'read', error, detail: 'x'.repeat(510) })
for (const e of ['offline', 'again', { name: 'Unavailable' }, null, null]) report(e)
analytics.resetBondFailureThrottleForTests()
report('again')
bond.reset()
await proxy.track(event)
events.push(bond.config)
bond.configure({ verbose: true })
events.push(bond.config)
process.stdout.write(JSON.stringify({ logs, events }))
