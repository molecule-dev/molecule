import * as api from '@molecule/api-bond'
const messages = []
function validate() {
  try {
    api.validateBonds()
    messages.push('ok')
  } catch (e) {
    messages.push(e.message)
  }
}
for (const type of ['sms', 'payments', 'sms', 'ai']) api.expectBond(type)
api.bond('ai', 'x', 'test')
validate()
api.unexpectBond('payments')
api.bond('sms', 'a')
validate()
api.bond('ai', 'default')
validate()
api.reset()
validate()
api.configure({ strict: true })
api.configure({ verbose: true })
const calls = []
const logger = api.getLogger()
const analytics = api.getAnalytics()
await analytics.track({ name: 'ignored' })
for (const id of ['one', 'two']) {
  api.bond('logger', { info: (...args) => calls.push([id, ...args]) })
  api.bond(
    'analytics',
    Object.fromEntries(
      ['track', 'identify', 'page'].map((op) => [op, (e) => calls.push([id, op, e])]),
    ),
  )
  logger.info('hello', 1)
  await analytics.identify({ userId: 'alice' })
  await analytics.track({ name: 'signup' })
  await analytics.page({ path: '/' })
  api.bond('analytics', null)
  api.bond('logger', null)
}
const levels = []
for (const min of ['debug', 'garbage', 'SILENT', 'warn']) {
  process.env.LOG_LEVEL = min
  for (const op of ['trace', 'debug', 'info', 'warn', 'error']) {
    console[op] = (message) => levels.push(message)
    logger[op](min + '-' + op)
  }
}
console.log(JSON.stringify({ messages, calls, levels, config: api.config }))
