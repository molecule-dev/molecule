import { createServer } from 'node:http'
import { createHmac, randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import { createProvider as webhook } from '@molecule/api-notifications-webhook'
import { createProvider as slack } from '@molecule/api-notifications-slack'
import { createHttpAnalyticsProvider } from '@molecule/api-analytics-http'
import { createHttpSink } from '@molecule/api-activity-http'

const secret = randomBytes(24).toString('hex')
const events = []
const server = createServer(async (req, res) => {
  let body = ''
  req.setEncoding('utf8')
  for await (const chunk of req) body += chunk
  const input = JSON.parse(body)
  const signature = req.headers['x-signature-256']
  if (req.url.startsWith('/webhook')) {
    const expected = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex')
    if (signature !== expected) throw new Error('Signature mismatch')
  }
  for (const field of ['timestamp', 'sentAt']) {
    if (input[field]) {
      if (new Date(input[field]).toISOString() !== input[field])
        throw new Error('Invalid timestamp')
      input[field] = '<iso>'
    }
  }
  events.push([
    req.method,
    req.url,
    input,
    req.headers['content-type'],
    req.headers.authorization === 'Bearer ' + secret,
    req.headers['x-molecule-app-id'],
  ])
  res.writeHead(req.url.endsWith('/error') ? 422 : 200)
  res.end()
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const url = 'http://127.0.0.1:' + server.address().port
const item = { subject: 'Café', body: 'Hello', metadata: { active: true } }
const results = []
for (const suffix of ['', '/error']) {
  results.push(await slack({ webhookUrl: url + '/slack' + suffix }).send(item))
  results.push(await webhook({ url: url + '/webhook' + suffix, secret }).send(item))
}
const analytics = createHttpAnalyticsProvider({ url: url + '/analytics', source: 'test' })
await analytics.identify({ userId: 'example' })
await analytics.track({ name: 'event' })
await analytics.page({ path: '/' })
await analytics.group('team')
await createHttpAnalyticsProvider({
  url: url + '/analytics/error',
  onError: (e) => results.push(e.message),
}).track({ name: 'error' })
await createHttpSink({ url: url + '/activity', token: secret, appId: 'test' }).record(item)
const expected = events.splice(0)
console.log(JSON.stringify({ url, secret, item }))
const lines = createInterface({ input: process.stdin })
for await (const line of lines) {
  if (line === 'done') break
}
console.log(JSON.stringify({ expected, events, results }))
server.close()
