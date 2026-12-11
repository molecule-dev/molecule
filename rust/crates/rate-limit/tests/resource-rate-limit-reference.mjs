import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modules] = process.argv.slice(2)
const load = (name) => import(pathToFileURL(join(modules, '@molecule', name, 'dist', 'index.js')))
const { default: express } = await import(pathToFileURL(join(modules, 'express', 'index.js')))
const { bond } = await load('api-bond')
const { getUserId, rateLimitResourceRoute } = await load('api-resource')
const keys = []
const logs = []
const record =
  (level) =>
  (message, { scope }) =>
    logs.push({ level, message, fields: { scope } })
bond('logger', { warn: record('warn'), error: record('error') })
const app = express()
app.get(
  '/:which',
  (request, response, next) => {
    if (request.params.which === 'actor') {
      response.locals.session = { userId: '00000000-0000-0000-0000-000000000000' }
    }
    next()
  },
  rateLimitResourceRoute('rust-resource:upload', getUserId),
  (_request, response) => response.json({ ok: true }),
)
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
const responses = []
try {
  for (const [index, path] of ['guest', 'guest', 'guest', 'guest', 'actor', 'guest'].entries()) {
    if (index === 2) {
      bond('rate-limit', {
        async consume(key) {
          keys.push(key)
          const count = keys.length
          if (count === 4) throw new Error('Synthetic limiter unavailable')
          return {
            allowed: count !== 2,
            total: 1,
            remaining: 0,
            resetAt: new Date(5_501),
            retryAfter: count === 2 ? 3 : undefined,
          }
        },
      })
    }
    const response = await fetch(`http://127.0.0.1:${server.address().port}/${path}`, {
      headers: { 'x-forwarded-for': '192.0.2.1' },
    })
    const headers = {}
    for (const name of [
      'ratelimit-limit',
      'ratelimit-remaining',
      'ratelimit-reset',
      'retry-after',
    ]) {
      const value = response.headers.get(name)
      if (value !== null) headers[name] = value
    }
    responses.push({ status: response.status, headers, body: await response.json() })
  }
  assert.equal(logs.length, 2)
  process.stdout.write(JSON.stringify({ responses, keys, logs }))
} finally {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
}
