import * as bond from '@molecule/api-bond'
import * as errors from '@molecule/api-error-tracking'
import * as notifications from '@molecule/api-notifications'
const logs = []
const logger = bond.getLogger()
const analytics = bond.getAnalytics()
const metrics = []
await analytics.track({ name: 'before' })
for (const id of ['one', 'two']) {
  bond.bondSingleton(
    'logger',
    Object.fromEntries(
      ['trace', 'debug', 'info', 'warn', 'error'].map((key) => [
        key,
        (msg) => logs.push([id, key, msg]),
      ]),
    ),
  )
  bond.bondSingleton(
    'analytics',
    Object.fromEntries(
      ['identify', 'track', 'page'].map((key) => [
        key,
        async (message) => metrics.push([id, key, message]),
      ]),
    ),
  )
  logger.debug('connected')
  await analytics.identify({ userId: 'a' })
  await analytics.track({ name: 'event' })
  await analytics.page({ path: '/' })
}
bond.unbondSingleton('analytics')
await analytics.track({ name: 'after' })
const diagnostics = { logs: logs.splice(0), metrics }
function observe() {
  return [
    errors.captureException(new Error('x')),
    errors.captureMessage('x'),
    errors.setUser(null),
    errors.flush(),
  ]
}
const reports = [await Promise.all(observe())]
errors.setProvider(
  new Proxy(
    {},
    {
      get: () => () => {
        throw new Error('test')
      },
    },
  ),
)
reports.push(await Promise.all(observe()), logs.splice(0))
const channels = [notifications.hasProvider(), await notifications.notifyAll({ name: 'test' })]
for (const id of ['ok', 'fail', 'throws']) {
  notifications.setProvider(id, {
    send: async (item) => {
      if (id === 'throws') throw new Error('delivery')
      if (id === 'fail') return { success: false, error: 'rejected' }
      return { success: true, channel: 'overridden', id: item.name }
    },
  })
}
const results = await notifications.notifyAll({ name: 'test' })
channels.push(
  notifications.hasProvider(),
  [...notifications.getAllProviders().keys()],
  results.map(({ sentAt, ...result }) => result),
  logs,
)
console.log(JSON.stringify({ diagnostics, reports, channels }))
