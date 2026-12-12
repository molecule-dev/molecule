import { bond } from '@molecule/api-bond'
import { provider, rateLimitResourceRoute, isUuid } from './workspace-contracts.mjs'
let now = 1700000000123
Date.now = () => now
bond('rate-limit', provider)
provider.configure({ windowMs: 60000, max: 7 })
const routes = []
for (const actor of [undefined, 'user'])
  for (const scope of ['one', 'two']) {
    let i = 0
    for (const limits of [
      { max: 5, windowMs: 3000, cost: 2 },
      { cost: 2 },
      {},
      { max: 1 },
      { cost: 3 },
      { windowMs: 4000 },
      { max: 6 },
      undefined,
      { cost: 3 },
      { cost: 2 },
    ]) {
      const row = { actor, scope, limits, headers: {}, code: 200, now }
      const res = {
        locals: {},
        setHeader(k, v) {
          row.headers[k] = v
        },
        status(code) {
          row.code = code
          return this
        },
        json(body) {
          row.body = body
        },
      }
      await rateLimitResourceRoute(scope, () => actor, limits)({ ip: '127.0.0.1' }, res, () => {})
      routes.push(row)
      now += ++i % 4 === 0 ? 2000 : 500
    }
  }
const extra = [
  'ffffffff-ffff-ffff-ffff-ffffffffffff',
  'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF',
  'ffffffff-ffff-ffff-ffff-fffffffffffe',
  '00000000-0000-0000-0000-000000000000',
]
const checks = []
for (let i = 0; i < 10000; i++)
  await provider.consume('fill' + i, 1, { windowMs: i === 3 ? 200 : 50000, max: 2 })
checks.push(await provider.consume('overflow'))
now += 300
checks.push(await provider.consume('replacement'))
console.log(JSON.stringify({ routes, extra: extra.map((s) => [s, isUuid(s)]), checks }))
