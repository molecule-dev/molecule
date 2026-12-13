/** Read only numeric table literals from the canonical withholding implementation. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { format } from 'prettier'
import ts from 'typescript'

function literal(node) {
  if (ts.isNumericLiteral(node)) return Number(node.text)
  if (ts.isAsExpression(node)) return literal(node.expression)
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(literal)
  if (ts.isObjectLiteralExpression(node))
    return Object.fromEntries(
      node.properties.map((p) => {
        assert(ts.isPropertyAssignment(p) && p.name.text)
        return [p.name.text, literal(p.initializer)]
      }),
    )
  throw Error('Expected static payroll table, found ' + ts.SyntaxKind[node.kind])
}
const tables = {}
for (const file of ['tax-year', 'federal', 'fica', 'state']) {
  const path = new URL(
    '../../packages/api/utilities/payroll-tax-us/src/' + file + '.ts',
    import.meta.url,
  )
  const source = ts.createSourceFile(
    file + '.ts',
    readFileSync(path, 'utf8'),
    ts.ScriptTarget.Latest,
  )
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (name.text !== 'STATE_CALCULATORS') tables[name.text] = literal(initializer)
    }
  }
}
const out = new URL('../data/payroll.json', import.meta.url)
const json = await format(JSON.stringify(tables), { parser: 'json', printWidth: 100 })
if (process.argv.includes('--check'))
  assert.equal(readFileSync(out, 'utf8'), json, 'Run sync-payroll.mjs')
else writeFileSync(out, json)
