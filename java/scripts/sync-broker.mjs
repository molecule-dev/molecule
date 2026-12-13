/** Extract hosted service limits and errors without evaluating provider code. */
import { readFile, writeFile, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { format } from 'prettier'
const ts = createRequire(new URL('../reference/package.json', import.meta.url))('typescript')
const root = new URL('../../packages/api/bonds/', import.meta.url)
const target = new URL('../core/src/main/resources/dev/molecule/broker.json', import.meta.url)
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
const specs = {}
for (const id of (await readdir(root)).sort()) {
  const file = new URL(
    id + '/molecule/src/' + (id === 'moderation' ? 'classifier.ts' : 'provider.ts'),
    root,
  )
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') continue
    throw e
  }
  const source = ts.createSourceFile(file.pathname, text, ts.ScriptTarget.Latest, true)
  const defs = source.statements
    .filter(ts.isVariableStatement)
    .flatMap((s) => s.declarationList.declarations)
  const hints = defs.find((d) => d.name.text === 'HINTS')
  if (!hints) continue
  const limits = defs.find((d) => d.name.text.endsWith('LIMITS'))
  if (!limits) throw Error('Missing limits for ' + id)
  specs[id] = { hints: literal(hints.initializer), limits: literal(limits.initializer) }
}
if (!specs.geolocation) throw Error('Missing broker definitions')
const content = await format(JSON.stringify(specs), { parser: 'json', printWidth: 100 })
if (process.argv.includes('--check')) {
  if ((await readFile(target, 'utf8')) !== content)
    throw Error('Run node java/scripts/sync-broker.mjs')
} else await writeFile(target, content)
console.log('Checked ' + Object.keys(specs).length + ' hosted service definitions.')
