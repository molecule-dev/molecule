import { registerHooks } from 'node:module'

const names = [
  'count',
  'create',
  'deleteById',
  'findById',
  'findMany',
  'getPool',
  'hasPool',
  'query',
  'updateById',
  'withTransaction',
]
const database = `data:text/javascript,${names.map((name) => `export function ${name}() {throw new Error('Arithmetic fixture unexpectedly called the database')}`).join('\n')}`
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@molecule/api-database') return { url: database, shortCircuit: true }
    return next(specifier, context)
  },
})
const { computeTotals } = await import('../../../../packages/api/resources/invoice/src/service.ts')
hooks.deregister()

const cases = JSON.parse((await Array.fromAsync(process.stdin.setEncoding('utf8'))).join(''))
process.stdout.write(
  JSON.stringify(cases.map(({ items, tax_rate }) => computeTotals(items, tax_rate))),
)
