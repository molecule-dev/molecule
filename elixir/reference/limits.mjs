import * as p from '@molecule/api-rate-limit'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
process.env.LOG_LEVEL = 'silent'
const [kind, key, phase] = process.argv.slice(2)
const redis = kind === 'redis'
const api = await import('@molecule/api-rate-limit-' + kind)
const output = { errors: [] }
assert(!p.hasProvider())
try {
  p.getProvider()
} catch (e) {
  output.missing = e.message
}
if (phase === 'failure') {
  const rows = []
  for (const failMode of ['open', 'closed']) {
    const r = api.createProvider({ url: 'redis://127.0.0.1:6379', failMode })
    r.configure({ max: 4, windowMs: 60000, keyPrefix: 'contract' })
    const result = await r.consume(key, 2)
    delete result.resetAt
    rows.push([failMode, result, await r.getRemaining(key)])
  }
  console.log(JSON.stringify(rows))
  process.exit(0)
}
const provider = redis ? api.createProvider({ url: 'redis://127.0.0.1:6379' }) : api.provider
p.setProvider(provider)
assert(p.hasProvider() && p.getProvider() === provider)
p.configure({ max: 4, windowMs: 60000, keyPrefix: 'contract' })
if (phase === 'verify') {
  output.remaining = await p.getRemaining(key)
  await p.reset(key)
} else {
  const now = Date.now()
  const project = (r) => {
    assert(r.resetAt instanceof Date)
    assert(r.resetAt.getTime() >= now + 60000 && r.resetAt.getTime() <= Date.now() + 60000)
    const { resetAt, ...rest } = r
    return rest
  }
  output.rows = [
    project(await p.check(key)),
    project(await p.consume(key, 3)),
    project(await p.consume(key, 2)),
    await p.getRemaining(key),
  ]
  await p.refund(key, 1)
  output.rows.push(project(await p.consume(key, 2)), project(await p.check(key)))
  await p.reset(key)
  output.rows.push(project(await p.consume(key, 1, { max: 0 })), await p.getRemaining(key))
  for (const op of [
    () => p.configure({ max: -1 }),
    () => p.consume(key, 0),
    () => p.consume(key, 1.5),
    () => p.refund(key, 1.2),
    () => p.consume(key, 1, { windowMs: 0 }),
    ...(redis ? [() => p.consume(key, 1001, { max: 1200 })] : []),
  ]) {
    try {
      await op()
    } catch (e) {
      output.errors.push(e.message)
    }
  }
  output.http = []
  const middleware = p.createRateLimitMiddleware({
    max: 2,
    windowMs: 60000,
    keyPrefix: 'web:',
    skipSuccessfulRequests: true,
  })
  for (const code of [200, 401, 404, 200]) {
    const res = Object.assign(new EventEmitter(), {
      statusCode: code,
      headers: {},
      set(k, v) {
        this.headers[k.toLowerCase()] = v
        return this
      },
      status(k) {
        this.statusCode = k
        return this
      },
      json(b) {
        this.body = b
      },
    })
    await middleware({ ip: key }, res, () => res.emit('finish'))
    assert(Number(res.headers['ratelimit-reset']) >= Math.ceil((now + 60000) / 1000))
    delete res.headers['ratelimit-reset']
    output.http.push([res.statusCode, res.headers, res.body ?? null])
  }
  await p.reset('web:' + key)
  await p.consume(key, 2)
}
console.log(JSON.stringify(output))
process.exit(0)
