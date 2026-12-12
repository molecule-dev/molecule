import { createConsoleSink } from '@molecule/api-activity-console'
import { createHttpSink } from '@molecule/api-activity-http'
import { createHttpAnalyticsProvider } from '@molecule/api-analytics-http'
import * as logging from '@molecule/api-logger'
import { consoleLogger } from '@molecule/api-logger-console'
const levels = ['trace', 'debug', 'info', 'warn', 'error']
const logs = []
for (const name of levels) console[name] = (...args) => logs.push([name, args])
logging.setLogger(consoleLogger)
const states = [logging.hasLogger()]
for (const level of [...levels, 'silent']) {
  logging.setLevel(level)
  states.push(logging.getLevel())
  for (const name of levels) logging.logger[name]('test', 12)
}
logging.resetLogger()
logging.setLevel('info')
states.push(logging.hasLogger())
const event = {
  id: 'fixture',
  type: 'sample',
  status: 'complete',
  timestamp: 42,
  other: 'metadata',
}
await createConsoleSink().record(event)
const requests = []
const errors = []
globalThis.fetch = async (url, options) => {
  const body = JSON.parse(options.body)
  if (body.sentAt) {
    if (!Number.isFinite(Date.parse(body.sentAt))) throw new Error('Bad timestamp')
    delete body.sentAt
  }
  requests.push([
    url,
    options.method,
    options.headers.Authorization ?? null,
    options.headers['X-Molecule-App-Id'] ?? null,
    body,
  ])
  return new Response(null, { status: 503, statusText: 'Service Unavailable' })
}
await createHttpSink({
  url: 'https://example.invalid/activity',
  token: 'example',
  appId: 'abc',
}).record(event)
const provider = createHttpAnalyticsProvider({
  url: 'https://example.invalid/track',
  source: 'application',
  onError: (error) => errors.push(error.message),
})
await provider.identify({ userId: 'id' })
await provider.track({ name: 'event' })
await provider.page({ name: 'page' })
await provider.group('group', { key: 'value' })
await provider.group('second')
process.stdout.write(JSON.stringify({ logs, states, requests, errors }))
