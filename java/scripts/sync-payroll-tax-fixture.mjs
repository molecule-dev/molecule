import { createRequire } from 'node:module'
import { format } from 'prettier'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'

const source = new URL('../../packages/api/utilities/payroll-tax-us/src/', import.meta.url)
const fixture = new URL('../core/src/main/resources/dev/molecule/payroll-tax.json', import.meta.url)
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(source.href) && /^\.\/[^/]+\.js$/.test(specifier)) {
      return nextResolve(specifier.slice(0, -3) + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { calculatePayrollTax } = await import(new URL('calculate.ts', source))
hooks.deregister()
const names = [
  'federalCents',
  'ficaCents',
  'medicareCents',
  'additionalMedicareCents',
  'stateCents',
  'preTaxCents',
  'taxCents',
  'netCents',
]
const statuses = ['single', 'married-jointly', 'married-separately', 'head-of-household']
const periods = ['weekly', 'biweekly', 'semimonthly', 'monthly', 'annual']
const states = [undefined, 'cA', 'NY', 'TX', 'FL', 'IL', 'MA', 'unknown']
const wages = [0, 11111, 49999, 500000, 3400000, 11529006, 500000000]
const ytd = [0, 16850000, 17600000, 19999000, 20001000]
const hash = createHash('sha256')
let caseCount = 0
for (const year of [2024, 2025]) {
  for (const filingStatus of statuses) {
    for (const payPeriod of periods) {
      for (const state of states) {
        for (const grossCents of wages) {
          for (const ytdCents of ytd) {
            const preTax = [
              undefined,
              { retirement401k: 25000 },
              { healthPremium: 10000 },
              { retirement401k: 12001, healthPremium: 903 },
              { retirement401k: -2500, healthPremium: 1001 },
            ][caseCount % 5]
            const row = calculatePayrollTax({
              year,
              filingStatus,
              payPeriod,
              state,
              grossCents,
              ytdCents,
              preTax,
              stateAllowances: caseCount % 4,
            })
            hash.update(names.map((name) => row[name]).join(',') + '\n')
            caseCount++
          }
        }
      }
    }
  }
}
const output = await format(
  JSON.stringify({ cases: caseCount, sha256: hash.digest('hex') }, null, 2) + '\n',
  { parser: 'json', printWidth: 100 },
)
if (process.argv.includes('--check')) {
  if ((await readFile(fixture, 'utf8')) !== output) {
    throw new Error(
      'Payroll TypeScript contract fixture changed. Run node java/scripts/sync-payroll-tax-fixture.mjs.',
    )
  }
} else {
  await writeFile(fixture, output)
}

const ts = createRequire(new URL('../reference/package.json', import.meta.url))('typescript')
function literal(value) {
  if (ts.isStringLiteralLike(value)) return value.text
  if (ts.isNumericLiteral(value)) return Number(value.text)
  if (ts.isAsExpression(value)) return literal(value.expression)
  if (ts.isArrayLiteralExpression(value)) return value.elements.map(literal)
  if (ts.isObjectLiteralExpression(value))
    return Object.fromEntries(value.properties.map((p) => [p.name.text, literal(p.initializer)]))
  if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.AsteriskToken)
    return literal(value.left) * literal(value.right)
  throw new Error('Unsupported expression ' + value.getText())
}
const tables = {}
for (const name of ['federal', 'fica', 'state', 'tax-year']) {
  const file = new URL(name + '.ts', source)
  const tree = ts.createSourceFile(
    file.pathname,
    await readFile(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
  for (const statement of tree.statements.filter(ts.isVariableStatement)) {
    for (const decl of statement.declarationList.declarations) {
      if (/^[A-Z_]+$/.test(decl.name.text) && decl.name.text !== 'STATE_CALCULATORS')
        tables[decl.name.text] = literal(decl.initializer)
    }
  }
}
const target = new URL(
  '../core/src/main/resources/dev/molecule/payroll-tables.json',
  import.meta.url,
)
const contents = await format(JSON.stringify(tables), { parser: 'json', printWidth: 100 })
if (process.argv.includes('--check')) {
  if ((await readFile(target, 'utf8')) !== contents)
    throw new Error('Java payroll tables drifted from TypeScript')
} else await writeFile(target, contents)
