const logs = []
const levels = ['trace', 'debug', 'info', 'warn', 'error']
const capture = Object.fromEntries(
  levels.map((key) => [key, (...args) => logs.push([key, ...args])]),
)
Object.assign(console, capture)
console.log = capture.debug
const bond = await import('@molecule/api-bond')
const api = await import('@molecule/api-logger')
const basic = await import('@molecule/api-logger-console')
const loglevel = await import('@molecule/api-logger-loglevel')
const activity = await import('@molecule/api-activity-console')
const errors = await import('@molecule/api-error-tracking-console')
const result = {}
for (const key of levels) basic.provider[key]('message', 123)
result.basic = logs.splice(0)
const child = loglevel.createLogger({ name: 'child', level: 'warn' })
for (const key of levels) child[key]('child')
result.levels = []
for (const key of [...levels, 'silent']) {
  loglevel.setLevel(key)
  result.levels.push(loglevel.getLevel())
  for (const name of levels) loglevel.provider[name]('event')
}
result.filtered = logs.splice(0)
api.setLevel('info')
bond.bond('logger', capture)
await activity.provider.record({
  id: 'i',
  type: 'sync',
  status: 'done',
  timestamp: 42,
  detail: 'excluded',
})
result.activity = logs.splice(0)
errors.provider.setUser({ id: 'alice' })
const ids = []
for (const level of ['debug', 'info', 'warning', 'error', 'fatal']) {
  ids.push(
    errors.provider.captureMessage('event', level, {
      tags: { id: 'x' },
      extra: { test: true },
      ignored: 1,
    }),
  )
}
ids.push(errors.provider.captureException('error', { user: { id: 'bob' }, request: { path: '/' } }))
errors.provider.setUser(null)
ids.push(errors.provider.captureMessage('clear'))
result.flushed = await errors.provider.flush()
result.errors = logs.map(([key, msg, data], i) => {
  if (ids[i] !== data.eventId || !ids[i]) throw new Error('Unmatched event id')
  delete data.eventId
  return [key, msg, data]
})
process.stdout.write(JSON.stringify(result))
