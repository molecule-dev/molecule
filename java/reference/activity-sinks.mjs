import { setLogger } from '@molecule/api-logger'
import { createHttpSink } from '@molecule/api-activity-http'
import { createConsoleSink } from '@molecule/api-activity-console'
const logs = []
setLogger({ info: (...args) => logs.push(args) })
const event = {
  id: '123',
  type: 'email',
  status: 'captured',
  timestamp: '2026-03-04T01:02:03.456Z',
  recipient: 'user@example.test',
  summary: 'private',
  payload: { body: 'message' },
}
await createConsoleSink().record(event)
await createHttpSink({ url: process.argv[2], token: 'fixture', appId: 'demo' }).record(event)
console.log(JSON.stringify({ event, logs }))
