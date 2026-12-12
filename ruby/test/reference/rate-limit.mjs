import { provider as workspace } from '../../../packages/api/bonds/rate-limit/memory/src/provider.ts'
import * as api from '@molecule/api-rate-limit'
import { provider as memory } from '@molecule/api-rate-limit-memory'
import { createProvider } from '@molecule/api-rate-limit-redis'
const prefix = process.argv[2]
const start = 1700000000123
let now = start
Date.now = () => now
const redis = createProvider({ url: process.env.REDIS_URL || 'redis://127.0.0.1:6379' })
const output = {}
try {
  api.getProvider()
} catch (e) {
  output.missing = e.message
}
for (const [name, provider] of Object.entries({ workspace, memory, redis })) {
  now = start
  api.setProvider(provider)
  api.configure({ keyPrefix: prefix, windowMs: 2500, max: 3 })
  const ops = [
    ['check', 'a'],
    ['consume', 'a', 2],
    ['consume', 'a', 2],
    ['consume', 'a'],
    ['check', 'a'],
    ['getRemaining', 'a'],
    ['refund', 'a', 2],
    ['consume', 'a', 1, { max: 1 }],
    ['reset', 'a'],
    ['consume', 'a', 1, { max: 0 }],
    ['consume', 'a', 0],
    ['consume', 'a', 1.2],
    ['refund', 'a', 1.5],
    ['consume', 'a', 1, { windowMs: 0 }],
    ['configure', { max: -1 }],
    ['consume', 'a', 2],
    ['wait', 1000],
    ['check', 'a'],
    ['wait', 1500],
    ['check', 'a'],
  ]
  if (name === 'redis') ops.push(['consume', 'a', 1001, { max: 1001 }])
  if (name === 'workspace' || name === 'memory')
    ops.push(
      ['consume', 'long', 2, { windowMs: 15000, max: 3 }],
      ['wait', 3000],
      ['check', 'long'],
      ['getRemaining', 'long'],
      ['refund', 'long'],
      ['consume', 'long', 2],
      ['consume', 'long'],
      ['consume', 'long', 1, { max: 1, windowMs: 250 }],
      ['check', 'long'],
      ['wait', 12000],
      ['check', 'long'],
    )
  const results = []
  for (const [op, ...args] of ops) {
    try {
      if (op === 'wait') {
        now += args[0]
        results.push(null)
      } else results.push(await api[op](...args))
    } catch (e) {
      results.push(e.message)
    }
  }
  output[name] = { ops, results }
  await api.reset('a')
  if (name === 'redis') await api.consume('shared', 2)
}
api.setProvider(memory)
const middleware = api.createRateLimitMiddleware({
  max: 1,
  windowMs: 4000,
  keyPrefix: 'route:',
  skipFailedRequests: true,
})
output.http = []
for (const status of [500, 201, 200]) {
  let finish
  const row = { headers: {}, status }
  const res = {
    statusCode: status,
    set: (k, v) => {
      row.headers[k.toLowerCase()] = v
    },
    status(n) {
      row.status = n
      return this
    },
    json(body) {
      row.body = body
    },
    on(k, f) {
      finish = f
    },
  }
  await middleware({ ip: 'ip' }, res, () => finish?.())
  output.http.push(row)
}
process.stdout.write(JSON.stringify(output), () => process.exit(0))
