import { bond } from '@molecule/api-bond'
import * as tracking from '@molecule/api-error-tracking'
import { provider } from '@molecule/api-error-tracking-console'
import { provider as activity } from '@molecule/api-activity-console'
import assert from 'node:assert/strict'
const out = {}
const methods = ['trace', 'debug', 'info', 'warn', 'error']
const logs = []
bond(
  'logger',
  Object.fromEntries(methods.map((level) => [level, (...args) => logs.push([level, ...args])])),
)
assert.equal(tracking.hasProvider(), false)
assert.equal(tracking.getOptionalProvider(), null)
try {
  tracking.getProvider()
} catch (e) {
  out.missing = e.message
}
async function capture() {
  tracking.setUser({ id: 'person' })
  return [
    tracking.captureMessage('start'),
    tracking.captureException('error'),
    await tracking.flush(),
  ]
}
out.absent = await capture()
tracking.setProvider(provider)
assert(tracking.hasProvider() && tracking.getProvider() === provider)
tracking.setUser({ id: 'person' })
for (const level of ['debug', 'info', 'warning', 'error', 'fatal']) {
  const id = tracking.captureMessage('event', level, {
    tags: { one: 'two' },
    extra: { v: 1 },
    request: { method: 'PUT' },
  })
  assert.equal(logs.at(-1)[2].eventId, id)
  delete logs.at(-1)[2].eventId
}
const id = tracking.captureException('oops', { user: { id: 'another' } })
assert.equal(logs.at(-1)[2].eventId, id)
delete logs.at(-1)[2].eventId
tracking.setUser(null)
assert(await tracking.flush(10))
out.events = logs.splice(0)
const fail = () => {
  throw Error('offline')
}
tracking.setProvider({ captureMessage: fail, captureException: fail, setUser: fail, flush: fail })
out.failed = await capture()
out.warnings = logs.splice(0).map(([level, msg, { error }]) => [level, msg, error.message])
await activity.record({
  type: 'sms',
  status: 'sent',
  timestamp: 'now',
  id: '1',
  recipient: 'private',
  payload: { body: 'private' },
})
out.activity = logs.splice(0)
for (const level of [...methods, 'log']) console[level] = (...args) => logs.push([level, ...args])
const consoleSink = await import('@molecule/api-logger-console')
assert.equal(consoleSink.provider, consoleSink.consoleLogger)
for (const level of methods) consoleSink.provider[level]('first', 'second')
out.console = logs.splice(0)
const levels = await import('@molecule/api-logger-loglevel')
out.levelMap = levels.levelMap
out.levels = []
for (const level of Object.keys(levels.levelMap)) {
  levels.setLevel(level)
  assert.equal(levels.getLevel(), level)
  for (const op of methods) levels.provider[op](op)
  out.levels.push([level, logs.splice(0).map(([, msg]) => msg)])
}
const a = levels.createLogger({ name: 'a' })
levels.createLogger({ name: 'a', level: 'warn' })
a.info('suppressed')
a.warn('kept')
out.shared = logs.map(([, msg]) => msg)
process.stdout.write(JSON.stringify(out))
