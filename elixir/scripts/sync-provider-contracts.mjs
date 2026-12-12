/** Only accept wrappers whose entire operation is a direct, ordered call to the bonded provider. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { formatJson } from '../reference/format.mjs'
const ts = createRequire(new URL('../reference/package.json', import.meta.url))('typescript')
const packages =
  'agent-transcript audit compliance crypto-prices document-text drug-database equity-prices feature-flags flights fx-rates hotels import-export media-streaming nutrition-database oauth-client permissions reporting screenshots text-provenance travel weather web-content workflow'.split(
    ' ',
  )
const output = new URL('../apps/molecule_core/priv/provider-contracts.json', import.meta.url)
const profiles = {}
for (const type of packages) {
  const dir = new URL('../../packages/api/core/' + type + '/src/', import.meta.url)
  const text = readFileSync(new URL('provider.ts', dir), 'utf8')
  const source = ts.createSourceFile('provider.ts', text, ts.ScriptTarget.Latest, true)
  assert.equal(source.parseDiagnostics.length, 0)
  assert(
    text.includes("const BOND_TYPE = '" + type + "'") && text.includes('expectBond(BOND_TYPE)'),
    type,
  )
  const error = text.match(/defaultValue:\s*(["'])(.*?)\1/)[2]
  const methods = []
  for (const statement of source.statements) {
    if (
      !ts.isVariableStatement(statement) ||
      !statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    )
      continue
    for (const d of statement.declarationList.declarations) {
      const name = d.name.text
      if (['hasProvider', 'setProvider', 'getProvider'].includes(name)) continue
      const fn = d.initializer
      assert(ts.isArrowFunction(fn) && fn.body.statements.length === 1, name)
      const [ret] = fn.body.statements
      assert(ts.isReturnStatement(ret) && ts.isCallExpression(ret.expression), name)
      const call = ret.expression
      assert.equal(call.expression.expression.getText(), 'getProvider()', name)
      const params = fn.parameters.map((p) => p.name.text)
      assert.deepEqual(
        call.arguments.map((p) => p.getText()),
        params,
        name,
      )
      assert(
        fn.parameters.every((p) => !p.initializer && !p.dotDotDotToken),
        name,
      )
      const required = fn.parameters.filter((p) => !p.questionToken).length
      assert(
        fn.parameters.slice(required).every((p) => p.questionToken),
        name,
      )
      methods.push({ name, operation: call.expression.name.text, params, required })
    }
  }
  assert(methods.length > 0, type)
  profiles[type] = { error, methods }
}
const content = await formatJson(JSON.stringify(profiles))
if (process.argv.includes('--check'))
  assert(readFileSync(output, 'utf8') === content, 'Stale provider contracts')
else writeFileSync(output, content)
console.log('Checked', packages.length, 'core provider contracts.')
