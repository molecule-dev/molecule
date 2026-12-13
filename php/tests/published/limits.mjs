import { text as readStdin } from 'node:stream/consumers'
import * as rate from '@molecule/api-rate-limit'
import { provider } from '@molecule/api-rate-limit-memory'
import { createProvider } from '@molecule/api-rate-limit-redis'
const { prefix, redis } = JSON.parse(await readStdin(process.stdin))
const now = Date.now
let time = 1700000000000
Date.now = () => time
const results = [rate.hasProvider()]
try {
  rate.getProvider()
} catch (e) {
  results.push(e.message)
}
const selected = redis
  ? createProvider({ url: process.env.REDIS_URL, keyPrefix: prefix })
  : process.argv[2]
    ? (await import(process.argv[2])).provider
    : provider
rate.setProvider(selected)
results.push(rate.hasProvider(), rate.getProvider() === selected)
rate.configure({ windowMs: 2100, max: 3, keyPrefix: 'demo' })
const ops = [
  ['check', 'a'],
  ['consume', 'a', 2],
  ['consume', 'a', 2],
  ['consume', 'a'],
  ['check', 'a'],
  ['refund', 'a', 2],
  ['getRemaining', 'a'],
  ['consume', 'a', 3, { max: 8 }],
  ['consume', 'b', 1, { max: 0 }],
  ['consume', 'a', 0],
  ['consume', 'a', 1.2],
  ['refund', 'a', 1.5],
  ['configure', { max: -1 }],
  ['consume', 'b', 1, { windowMs: 0 }],
  ['reset', 'b'],
  ['consume', 'b', 2],
  ['check', 'a'],
]
if (redis) ops.push(['consume', 'c', 1001, { max: 2000 }])
for (const [method, ...args] of ops) {
  try {
    const result = await rate[method](...args)
    if (result?.resetAt) result.resetAt = result.resetAt.getTime()
    results.push(result)
  } catch (e) {
    results.push(e.message)
  }
  time += 100
}
time += 3000
results.push(await rate.getRemaining('b'))
const middleware = rate.createRateLimitMiddleware({
  max: 1,
  windowMs: 2100,
  keyPrefix: 'web:',
  skipFailedRequests: true,
})
for (const code of [500, 200, 200]) {
  const headers = {}
  let finish
  const res = {
    statusCode: code,
    set(k, v) {
      headers[k] = v
    },
    status(v) {
      this.statusCode = v
      return this
    },
    json(body) {
      this.body = body
    },
    on(_, fn) {
      finish = fn
    },
  }
  await middleware({ ip: '127.0.0.1' }, res, () => {})
  finish?.()
  results.push([res.statusCode, headers, res.body ?? null])
}
for (const key of ['a', 'b', 'web:127.0.0.1']) await rate.reset(key)
Date.now = now
process.stdout.write(JSON.stringify(results), () => process.exit(0))
