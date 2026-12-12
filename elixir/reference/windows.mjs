import { registerHooks } from 'node:module'
import { bond } from '@molecule/api-bond'
const base = new URL('../../packages/api/', import.meta.url)
const hooks = registerHooks({
  resolve(id, context, next) {
    if (context.parentURL?.startsWith(base.href)) {
      if (id.startsWith('./')) return next(id.replace(/\.js$/, '.ts'), context)
      if (!id.startsWith('node:')) return next(id, { ...context, parentURL: import.meta.url })
    }
    return next(id, context)
  },
})
const { rateLimitResourceRoute } = await import(
  new URL('infrastructure/resource/src/route-rate-limit.ts', base)
)
const { provider } = await import(new URL('bonds/rate-limit/memory/src/provider.ts', base))
hooks.deregister()
bond('rate-limit', provider)
const key = 'resource:notes:actor:ada'
const rows = []
for (const options of [
  { windowMs: 120000, max: 5, cost: 2 },
  { cost: 2 },
  { max: 2, windowMs: 90000 },
  { cost: 1 },
  {},
]) {
  const row = {}
  const res = {
    setHeader(k, v) {
      row[k] = v
    },
    status(n) {
      row.status = n
      return this
    },
    json(body) {
      row.body = body
    },
  }
  await rateLimitResourceRoute('notes', () => 'ada', options)({}, res, () => {
    row.status = 200
  })
  row.balance = await provider.getRemaining(key)
  row.total = (await provider.check(key)).total
  rows.push(row)
}
await provider.refund(key, 2)
console.log(JSON.stringify({ rows, balance: await provider.getRemaining(key) }))
