import { readFileSync } from 'node:fs'
import { authorizers } from '@molecule/api-resource-user'
import * as limit from '@molecule/api-rate-limit'
import { provider } from '@molecule/api-rate-limit-memory'
import { createProvider } from '@molecule/api-rate-limit-redis'
const { prefix, redis, workspace } = JSON.parse(readFileSync(0, 'utf8'))
const now = 1700000000123
let offset = 0
Date.now = () => now + offset
const events = []
try {
  limit.getProvider()
} catch (e) {
  events.push(e.message)
}
const address = (process.env.MOLECULE_TEST_REDIS ?? '127.0.0.1:6379').split(':')
delete process.env.REDIS_URL
delete process.env.REDIS_PASSWORD
limit.setProvider(
  redis
    ? createProvider({ host: '127.0.0.1', port: Number(address.at(-1)), keyPrefix: prefix })
    : workspace
      ? (await import('./workspace-contracts.mjs')).provider
      : provider,
)
limit.configure({ max: 4, windowMs: 60000, keyPrefix: 'reference' })
const ops = [
  ['check'],
  ['consume', 2],
  ['consume', 3],
  ['getRemaining'],
  ['refund', 1],
  ['consume', 3],
  ['check'],
  ['consume', 1],
  ['refund', -1],
  ['refund', 10],
  ['consume', 0],
  ['consume', 2, { max: 0 }],
  ['consume', 2, { windowMs: 0 }],
  ['consume', 1, { windowMs: 90000, max: 1 }],
  ['check'],
  ['reset'],
  ['getRemaining'],
]
if (redis) ops.push(['consume', 1001, { max: 2000 }])
for (let i = 0; i < ops.length; i++) {
  const [op, ...args] = ops[i]
  offset = 750 * i
  try {
    events.push((await limit[op]('user', ...args)) ?? null)
  } catch (e) {
    events.push(e.message)
  }
}
const auth = []
for (let n = 0; n < 13; n++) {
  const email = n === 12 ? 'other@example.org' : n % 2 ? 'Case@Example.org' : ' case@example.org '
  const row = { email, headers: {}, code: 200 }
  const res = {
    locals: {},
    setHeader(k, v) {
      row.headers[k] = v
    },
    status(n) {
      row.code = n
      return this
    },
    json(body) {
      row.body = body
    },
  }
  await authorizers.rateLimitAuth({ body: { email }, params: {} }, res, () => {})
  auth.push(row)
}
const middleware = []
for (const [skipFailedRequests, skipSuccessfulRequests] of [
  [false, false],
  [true, false],
  [false, true],
]) {
  const keyPrefix = 'm' + middleware.length
  const handler = limit.createRateLimitMiddleware({
    max: 2,
    windowMs: 60000,
    keyPrefix,
    skipFailedRequests,
    skipSuccessfulRequests,
  })
  for (const statusCode of [400, 200, 200, 400]) {
    const row = {
      headers: {},
      code: statusCode,
      statusCode,
      keyPrefix,
      skipFailedRequests,
      skipSuccessfulRequests,
    }
    let finish
    const response = {
      statusCode,
      set(k, v) {
        row.headers[k] = v
        return this
      },
      status(n) {
        row.code = n
        return this
      },
      json(body) {
        row.body = body
      },
      on(e, cb) {
        finish = cb
      },
    }
    await handler({}, response, () => {})
    finish?.()
    await limit.getRemaining(keyPrefix + 'unknown')
    middleware.push(row)
  }
}
limit.configure({ max: 4, windowMs: 60000, keyPrefix: 'contract' })
await limit.consume('exchange', 2)
process.stdout.write(JSON.stringify({ ops, events, auth, middleware, offset }), () =>
  process.exit(0),
)
