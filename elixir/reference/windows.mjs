import { bond } from '@molecule/api-bond'
import { provider } from '@molecule/api-rate-limit-memory'
import { rateLimitResourceRoute } from '@molecule/api-resource'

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
