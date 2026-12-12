/** Only accept wrappers whose entire operation is a direct, ordered call to the bonded provider. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { formatJson } from '../reference/format.mjs'
const ts = createRequire(new URL('../reference/package.json', import.meta.url))('typescript')
const packages =
  'agent-transcript audit compliance crypto-prices document-text drug-database equity-prices feature-flags flights fx-rates hotels import-export media-streaming nutrition-database oauth-client permissions reporting screenshots text-provenance travel weather web-content workflow sms two-factor esign shipping video-meetings video-rooms webhook notification-center geolocation image multi-tenancy pdf sitemap templating calendar kyc scheduler search content cron deploy-rollout encryption upstream-balancer'.split(
    ' ',
  )
const output = new URL('../apps/molecule_core/priv/provider-contracts.json', import.meta.url)
const profiles = {}
for (const type of packages) {
  const dir = new URL('../../packages/api/core/' + type + '/src/', import.meta.url)
  const secondary = [
    'sms',
    'esign',
    'shipping',
    'video-meetings',
    'video-rooms',
    'webhook',
    'notification-center',
  ].includes(type)
  const text = ['provider', ...(secondary ? [type] : [])]
    .map((file) => readFileSync(new URL(file + '.ts', dir), 'utf8'))
    .join('\n')
  const source = ts.createSourceFile('provider.ts', text, ts.ScriptTarget.Latest, true)
  assert.equal(source.parseDiagnostics.length, 0)
  assert(text.includes("const BOND_TYPE = '" + type + "'"), type)
  const notRequired = ['deploy-rollout', 'upstream-balancer'].includes(type)
  const optional = text.includes('const getOptionalProvider')
  assert.equal(text.includes('expectBond(BOND_TYPE)'), !optional && !notRequired, type)
  const error = notRequired
    ? text.match(/'(No (?:deploy-rollout|upstream-balancer) provider set.*)'/)[1]
    : type === 'two-factor'
      ? "No 'two-factor' provider bonded. Bond one first using bond('two-factor', provider)."
      : text.match(/defaultValue:\s*(["'])(.*?)\1/)[2]
  const methods = []
  for (const statement of source.statements) {
    if (
      !ts.isVariableStatement(statement) ||
      !statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    )
      continue
    for (const d of statement.declarationList.declarations) {
      const name = d.name.text
      if (['hasProvider', 'setProvider', 'getProvider', 'getOptionalProvider'].includes(name))
        continue
      if (type === 'content' && name === 'isContentValidationError') continue
      if (type === 'cron' && name === 'close') {
        assert.equal(d.initializer.body.statements[0].getText(), 'await getProvider().close?.()')
        continue
      }
      const fn = d.initializer
      assert(ts.isArrowFunction(fn), name)
      const statements = fn.body.statements
      const conditional = statements?.length === 3
      let unsupported
      if (conditional) {
        assert.equal(statements[0].getText(), 'const provider = getProvider()', name)
        assert.equal(statements[1].expression.getText(), '!provider.' + name, name)
        unsupported = statements[1].getText().match(/defaultValue:\s*(["'])(.*?)\1/)[2]
      } else if (statements) assert.equal(statements.length, 1, name)
      const ret = statements?.at(-1)
      const voidCall = ret && ts.isExpressionStatement(ret)
      const call = ret ? ret.expression : fn.body
      assert(ts.isCallExpression(call), name)
      assert.equal(
        call.expression.expression.getText(),
        conditional ? 'provider' : 'getProvider()',
        name,
      )
      const params = fn.parameters.map((p) => p.name.text)
      assert.deepEqual(
        call.arguments.map((p) => p.getText()),
        params,
        name,
      )
      assert(
        fn.parameters.every(
          (p) => (!p.initializer || p.initializer.getText() === '{}') && !p.dotDotDotToken,
        ),
        name,
      )
      const required = fn.parameters.filter((p) => !p.questionToken && !p.initializer).length
      assert(
        fn.parameters.slice(required).every((p) => p.questionToken || p.initializer),
        name,
      )
      methods.push({
        name,
        operation: call.expression.name.text,
        params,
        required,
        unsupported,
        ...(fn.parameters.some((p) => p.initializer)
          ? { emptyDefaults: fn.parameters.map((p) => !!p.initializer) }
          : {}),
        ...(voidCall ? { discard: true } : {}),
      })
    }
  }
  assert(methods.length > 0, type)
  profiles[type] = {
    error,
    methods,
    ...(notRequired ? { notRequired: true } : {}),
    ...(optional ? { optional: true } : {}),
  }
}
const content = await formatJson(JSON.stringify(profiles))
if (process.argv.includes('--check'))
  assert(readFileSync(output, 'utf8') === content, 'Stale provider contracts')
else writeFileSync(output, content)
console.log('Checked', packages.length, 'core provider contracts.')
