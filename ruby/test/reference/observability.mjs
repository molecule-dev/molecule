import * as api from '@molecule/api-analytics'
import * as log from '@molecule/api-logger'

const events = []
const capture = async (fn) => {
  try {
    return await fn()
  } catch (e) {
    return e.message
  }
}
const analytics = [api.hasProvider(), await capture(() => api.getProvider())]
api.setProvider({ track: async (event) => events.push(event) })
analytics.push(
  api.hasProvider(),
  await capture(() => api.group('a')),
  await api.flush(),
  await api.reset(),
)
for (const error of [
  new Error('first'),
  new Error('second'),
  null,
  'bad',
  { name: 'custom' },
  'bad',
]) {
  api.trackBondFailure({ bond: 'mail', operation: 'send', error, detail: 'x'.repeat(540) })
}
api.resetBondFailureThrottleForTests()
api.trackBondFailure({ bond: 'mail', operation: 'send', error: new Error('y'.repeat(600)) })
const calls = []
api.setProvider(
  new Proxy(
    {},
    {
      get:
        (_, key) =>
        (...args) => {
          calls.push([key, ...args])
        },
    },
  ),
)
await api.identify({ user_id: 'a' })
await api.page({ name: 'index' })
await api.track({ name: 'open' })
await api.group('group', { size: 2 })
await api.flush()
await api.reset()
const levels = ['trace', 'debug', 'info', 'warn', 'error', 'silent']
const output = []
const logging = [log.getLevel(), log.hasLogger()]
const { logger } = log
for (const level of levels) {
  log.setLevel(level)
  log.setLogger(
    Object.fromEntries(levels.map((key) => [key, (...args) => output.push([level, key, ...args])])),
  )
  logging.push(log.getLevel(), log.hasLogger())
  for (const key of levels.slice(0, -1)) logger[key]('test', 1)
}
log.resetLogger()
logging.push(log.hasLogger())
console.log(JSON.stringify({ analytics, events, calls, logging, output }))
