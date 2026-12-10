import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const modules = process.argv[2]
const load = (name) => import(pathToFileURL(join(modules, name, 'dist/index.js')).href)
const { createConsoleSink, provider } = await load('api-activity-console')
const { setLevel, setLogger } = await load('api-logger')
const event = {
  id: 'rust-webhook-record',
  type: 'webhook',
  status: 'delivered',
  timestamp: '2026-12-08T06:00:00.000+01:00',
  recipient: 'rust-customer@example.test',
  summary: 'synthetic-description-with-private-information',
  payload: { code: 'synthetic-code' },
  result: { value: 'synthetic-provider-result' },
}
const received = []
const fallback = []
setLevel('info')
setLogger({ info: (...fields) => received.push(fields) })
const sink = createConsoleSink()
await sink.record(event)
await provider.record({
  id: 'rust-email-record',
  type: 'email',
  status: 'captured',
  timestamp: event.timestamp,
})
setLevel('warn')
await sink.record(event)
setLevel('info')

const fail = () => {
  throw new Error('synthetic-private-destination-details')
}
setLogger({ info: fail })
console.warn = (...values) => fallback.push(...values)
console.info = (...values) => fallback.push(...values)
await sink.record(event)
console.warn = fail
console.info = fail
await sink.record(event)

process.stdout.write(JSON.stringify({ received, fallback, brokenConsole: 'resolved' }))
