import { bond, unbond } from '@molecule/api-bond'
import { rateLimitResourceRoute as released } from '@molecule/api-resource'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
const source = await readFile(
  new URL('../../packages/api/infrastructure/resource/src/route-rate-limit.ts', import.meta.url),
  'utf8',
)
const moduleText = stripTypeScriptTypes(source)
  .replace("'@molecule/api-bond'", JSON.stringify(import.meta.resolve('@molecule/api-bond')))
  .replace(
    "'./route-helpers.js'",
    JSON.stringify(
      new URL('./route-helpers.js', import.meta.resolve('@molecule/api-resource')).href,
    ),
  )
const { rateLimitResourceRoute: workspace } = await import(
  'data:text/javascript;base64,' + Buffer.from(moduleText).toString('base64')
)
const rows = []
for (const [version, factory] of Object.entries({ released, workspace })) {
  for (let i = 0; i < 64; i++) {
    const scope = 'route:' + i
    const options =
      version === 'released'
        ? undefined
        : [
            {},
            { cost: i + 1 },
            { max: 0 },
            { windowMs: 2500 },
            { windowMs: 1000, max: 42, cost: 3 },
            undefined,
          ][i % 6]
    const actor = ['', null, 'id' + i, 'user'][i % 4]
    const ip = [null, '', '127.0.0.1', '::1', '192.0.2.1'][i % 5]
    const route = factory(scope, () => actor, options)
    const results = []
    for (const mode of ['missing', 'missing', 'ok', 'error', 'limited', 'missing']) {
      const logs = []
      bond('logger', {
        warn: (message, { scope }) => logs.push({ message, scope, failure: false }),
        error: (message, { scope }) => logs.push({ message, scope, failure: true }),
      })
      let call = null,
        next = 0,
        status = null,
        body = null
      const headers = {}
      if (mode === 'missing') unbond('rate-limit')
      else
        bond('rate-limit', {
          async consume(key, cost = 1, limits) {
            call = { key, cost, limits: limits ?? null }
            if (mode === 'error') throw new Error('test')
            return {
              allowed: mode === 'ok',
              remaining: i,
              total: 100,
              resetAt: new Date(1800000000000 + i),
              retryAfter: i % 2 ? 7 : undefined,
            }
          },
        })
      const res = {
        setHeader: (k, v) => (headers[k] = v),
        status(n) {
          status = n
          return this
        },
        json(b) {
          body = b
        },
      }
      await route({ ip }, res, () => next++)
      results.push({ mode, call, logs, next, decision: { headers, status, body } })
    }
    rows.push({ version, scope, actor, ip, options, i, results })
  }
}
process.stdout.write(JSON.stringify(rows))
