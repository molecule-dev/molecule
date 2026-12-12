import { createServer } from 'node:http'
import { once } from 'node:events'
import { gunzipSync } from 'node:zlib'
import assert from 'node:assert/strict'
delete process.env.SENTRY_DSN
process.env.SENTRY_ENVIRONMENT = 'testing'
process.env.SENTRY_TRACES_SAMPLE_RATE = '0'
const { provider } = await import('@molecule/api-error-tracking-sentry')
const disabled = [
  provider.captureMessage('ignored') ?? null,
  provider.captureException(new Error('ignored')) ?? null,
  await provider.flush(),
]
const events = new Map()
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks)
  const content = (req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString()
  const [, item, payload] = content.split('\n')
  if (JSON.parse(item).type === 'event') {
    const event = JSON.parse(payload)
    const { event_id, environment, level, user, tags, extra, message, exception } = event
    events.set(event_id, {
      environment,
      level,
      user: user ?? null,
      tags: tags ?? {},
      extra: extra ?? {},
      message: message ?? exception.values[0].value,
    })
  }
  res.end('{}')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  process.env.SENTRY_DSN = 'http://example@127.0.0.1:' + server.address().port + '/1'
  const user = { id: 'a', username: 'alpha', email: 'test@example.test', ipAddress: '192.0.2.1' }
  const context = {
    tags: { feature: 'checkout' },
    extra: { order: 7, request: 'old' },
    request: { method: 'POST', url: '/orders' },
    user: { id: 'b', username: 'beta' },
  }
  provider.setUser(user)
  const ids = [
    provider.captureMessage('hello'),
    provider.captureMessage('pay', 'warning', context),
    provider.captureException(new Error('failed'), { tags: { reason: 'demo' } }),
  ]
  provider.setUser(null)
  ids.push(provider.captureMessage('anonymous', 'debug'))
  for (const id of ids) assert.match(id, /^[0-9a-f]{32}$/)
  const flushed = await provider.flush(5000)
  assert.equal(events.size, 4)
  console.log(
    JSON.stringify({ disabled, user, context, events: ids.map((id) => events.get(id)), flushed }),
  )
} finally {
  server.closeAllConnections()
  server.close()
}
