import { text as readStdin } from 'node:stream/consumers'
import { createServer } from 'node:net'
import { setProvider as setAnalyticsProvider } from '@molecule/api-analytics'
import { authorizers } from '@molecule/api-resource-user'
import * as limit from '@molecule/api-rate-limit'
import { provider } from '@molecule/api-rate-limit-memory'
import { createProvider } from '@molecule/api-rate-limit-redis'
const input = JSON.parse(await readStdin(process.stdin))
const { prefix, redis, workspace, mode } = input
const now = 1700000000123
let offset = 0
Date.now = () => now + offset

if (mode === 'outage') {
  const telemetry = []
  setAnalyticsProvider({
    async identify() {},
    async track(event) {
      telemetry.push({
        name: event.name,
        bond: event.properties?.bond,
        operation: event.properties?.operation,
      })
    },
    async page() {},
  })
  const srv = createServer((sock) => {
    sock.on('data', (buf) => {
      const cmds = buf
        .toString()
        .split(/(?=\*\d+\r\n)/)
        .filter(Boolean)
      for (const c of cmds) {
        if (/\r\nINFO\r\n/i.test(c)) sock.write('$0\r\n\r\n')
        else if (/\r\n(CLIENT|PING|SELECT)\r\n/i.test(c)) sock.write('+OK\r\n')
        else sock.write('-ERR simulated outage\r\n')
      }
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  const closed = createProvider({ host: '127.0.0.1', port, keyPrefix: prefix, failMode: 'closed' })
  const open = createProvider({ host: '127.0.0.1', port, keyPrefix: prefix, failMode: 'open' })
  closed.configure({ windowMs: 60000, max: 4, keyPrefix: 'p' })
  open.configure({ windowMs: 60000, max: 4, keyPrefix: 'p' })
  const fmt = (r) => ({
    allowed: r.allowed,
    remaining: r.remaining,
    total: r.total,
    resetAt: r.resetAt.toISOString(),
    ...(r.retryAfter !== undefined ? { retryAfter: r.retryAfter } : {}),
  })
  const invalidConfig = []
  for (const bad of [
    { windowMs: 0, max: 4 },
    { windowMs: 60000, max: -1 },
  ]) {
    try {
      closed.configure(bad)
    } catch (e) {
      invalidConfig.push(e.message)
    }
  }
  // Partial-merge configure omits keyPrefix and preserves prior keyPrefix
  closed.configure({ windowMs: 30000, max: 4 })
  const out = {
    closedCheck: fmt(await closed.check('u')),
    closedConsume: fmt(await closed.consume('u', 1)),
    closedRemaining: await closed.getRemaining('u'),
    openCheck: fmt(await open.check('u')),
    openConsumeOk: fmt(await open.consume('u', 2)),
    openConsumeOverMax: fmt(await open.consume('u', 5)),
    openRemaining: await open.getRemaining('u'),
    refundSwallowed: true,
    resetThrew: false,
    invalidConfig,
    operations: [],
  }
  await open.refund('u', 1)
  try {
    await open.reset('u')
  } catch {
    out.resetThrew = true
  }
  out.operations = [...new Set(telemetry.map((t) => `${t.name}:${t.bond}:${t.operation}`))].sort()
  srv.close()
  await new Promise((r) => process.stdout.write(JSON.stringify(out), r))
  process.exit(0)
}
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
