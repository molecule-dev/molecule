import { getAnalytics, getLogger, bond, reset } from '@molecule/api-bond'
const logger = getLogger()
const analytics = getAnalytics()
const calls = []
for (const tag of [null, 'first', 'second', null]) {
  if (!tag) reset()
  else {
    const provider = new Proxy(
      {},
      {
        get:
          (_, method) =>
          (...args) =>
            calls.push([tag, method, args]),
      },
    )
    bond('logger', provider)
    bond('analytics', provider)
    for (const level of ['trace', 'debug', 'info', 'warn', 'error']) logger[level]('hello', 7)
  }
  await analytics.identify({ userId: '1' })
  await analytics.track({ name: 'help' })
  await analytics.page({ path: '/' })
}
process.stdout.write(JSON.stringify(calls))
