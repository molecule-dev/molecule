import * as api from '@molecule/api-rate-limit'
import { provider } from '@molecule/api-rate-limit-memory'
import { strict as assert } from 'node:assert'
const redis = process.argv[2]
const now = 1800000000000
Date.now = () => now
const rows = [api.hasProvider()]
try {
  api.getProvider()
} catch (e) {
  rows.push(e.message)
}
const limiter = redis
  ? (await import('@molecule/api-rate-limit-redis')).createProvider({ keyPrefix: redis })
  : provider
api.setProvider(limiter)
rows.push(api.hasProvider(), api.getProvider() === limiter)
for (const fn of [
  () => api.check('x'),
  () => api.consume('x', 2),
  () => api.getRemaining('x'),
  () => api.consume('x', 99),
  () => api.consume('x', 2, { max: 3, windowMs: 5001 }),
  () => api.refund('x'),
  () => api.consume('x', 2, { max: 3, windowMs: 5001 }),
  () => api.refund('x', -1),
  () => api.getRemaining('x'),
  () => api.refund('x', 9),
  () => api.check('x'),
  () => api.consume('x', 0),
  () => api.consume('x', -1),
  () => api.consume('x', 2 ** 53),
  () => api.refund('x', 2 ** 53),
  () => api.configure({ max: -1, windowMs: 2 }),
  () => api.configure({ max: 0, windowMs: 1234 }),
  () => api.consume('x'),
  () => api.consume('x', 1, { windowMs: 0 }),
  () => api.consume('x', 1, { max: 1 }),
  () => api.reset('x'),
  () => api.configure({ windowMs: 3000, max: 1, keyPrefix: 'new' }),
  () => api.consume('x'),
  () => api.check('x'),
  () => api.reset('x'),
  () => api.check('x'),
]) {
  try {
    let v = await fn()
    if (v?.resetAt) {
      v.resetAt = v.resetAt.getTime()
      v.retryAfter ??= null
    }
    rows.push(v ?? null)
  } catch (e) {
    rows.push(e.message)
  }
}
const handler = api.createRateLimitMiddleware({
  max: 1,
  windowMs: 4001,
  keyPrefix: 'service/',
  skipFailedRequests: true,
})
for (const code of [403, 201, 200]) {
  const row = { headers: {}, body: {}, status: code }
  let finish
  const res = {
    statusCode: code,
    set(k, v) {
      row.headers[k] = v
    },
    status(s) {
      row.status = s
      return this
    },
    json(b) {
      row.body = b
    },
    on(event, fn) {
      assert.equal(event, 'finish')
      finish = fn
    },
  }
  await handler({}, res, () => finish?.())
  rows.push(row)
}
await api.reset('service/unknown')
if (redis) {
  try {
    await api.consume('x', 1001, { max: 1001 })
  } catch (e) {
    rows.push(e.message)
  }
} else {
  for (let i = 0; i < 10000; i++) assert.equal((await api.consume('capacity' + i)).allowed, true)
  rows.push((await api.consume('overflow')).allowed)
  Date.now = () => now + 3000
  rows.push((await api.consume('overflow')).allowed)
}
process.stdout.write(JSON.stringify(rows), () => process.exit(0))
