import { bond } from '@molecule/api-bond'
import { setLogger } from '@molecule/api-logger'
import { createAnalyticsMiddleware } from '@molecule/api-middleware-analytics'
import { createRequestLoggingMiddleware } from '@molecule/api-middleware-request-logging'
const result = []
let now = 0
Date.now = () => now
const log = Object.fromEntries(
  ['trace', 'debug', 'info', 'warn', 'error'].map((level) => [
    level,
    (name, record) =>
      result.push([
        level,
        name,
        record.error ? { ...record, error: record.error.message } : record,
      ]),
  ]),
)
setLogger(log)
bond('logger', log)
bond('analytics', {
  track: async (event) => {
    if (event.properties.status === 503) throw new Error('unavailable')
    result.push(['track', event])
  },
})
for (const [path, status] of [
  ['/health', 200],
  ['/items', 201],
  ['/denied', 403],
  ['/error', 503],
]) {
  const req = { method: 'POST', path }
  const handlers = []
  const res = {
    statusCode: status,
    on: (event, handler) => {
      if (event !== 'finish') throw new Error(event)
      handlers.push(handler)
    },
  }
  const options = {
    baseFields: { app: 'test' },
    resolveFields: (req) => {
      if (status === 403) throw new Error('resolve')
      return { app: 'override', id: req.path }
    },
  }
  for (const middleware of [createRequestLoggingMiddleware(options), createAnalyticsMiddleware()])
    middleware(req, res, () => result.push(['next', path]))
  now += 25
  for (const handler of handlers) handler()
  await new Promise((r) => setImmediate(r))
}
console.log(JSON.stringify(result))
