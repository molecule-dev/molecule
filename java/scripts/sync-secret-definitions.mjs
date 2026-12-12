/** Extract public SecretDefinition literals without evaluating providers or reading environment values. */
import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { format } from 'prettier'
const ts = createRequire(new URL('../reference/package.json', import.meta.url))('typescript')
const root = new URL('../../', import.meta.url)
const target = new URL(
  '../core/src/main/resources/dev/molecule/secret-definitions.json',
  import.meta.url,
)
const manifest = JSON.parse(await readFile(new URL('../parity.json', import.meta.url), 'utf8'))
function literal(value) {
  if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.PlusToken)
    return literal(value.left) + literal(value.right)
  if (ts.isStringLiteralLike(value)) return value.text
  if (value.kind === ts.SyntaxKind.TrueKeyword) return true
  if (value.kind === ts.SyntaxKind.FalseKeyword) return false
  if (ts.isObjectLiteralExpression(value))
    return Object.fromEntries(
      value.properties.map((p) => {
        if (!ts.isPropertyAssignment(p) || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)))
          throw new Error('Expected static secret metadata')
        return [p.name.text, literal(p.initializer)]
      }),
    )
  if (ts.isArrayLiteralExpression(value)) return value.elements.map(literal)
  throw new Error('Expected a literal in secret metadata ' + ts.SyntaxKind[value.kind])
}
async function extract(path, common) {
  const text = await readFile(new URL(path, root), 'utf8')
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest)
  const fields = source.statements
    .filter(ts.isVariableStatement)
    .flatMap((s) => s.declarationList.declarations)
    .filter((d) =>
      common ? d.name.text === 'COMMON_SECRETS' : d.type?.getText(source) === 'SecretDefinition[]',
    )
  if (fields.length !== 1) throw new Error('Check secret metadata in ' + path)
  const data = literal(fields[0].initializer)
  return common ? Object.values(data) : data
}
const catalog = {}
for (const [name, { source }] of Object.entries(manifest.packages)) {
  const common = name === '@molecule/api-secrets'
  try {
    catalog[name] = await extract(
      source + '/src/' + (common ? 'registry' : 'secrets') + '.ts',
      common,
    )
  } catch (error) {
    if (common || error.code !== 'ENOENT') throw error
  }
}
const content = await format(JSON.stringify(catalog), { parser: 'json', printWidth: 100 })
if (process.argv.includes('--check')) {
  if ((await readFile(target, 'utf8')) !== content)
    throw new Error('Run node java/scripts/sync-secret-definitions.mjs')
} else await writeFile(target, content)
console.log('Checked secret metadata for ' + Object.keys(catalog).length + ' API packages.')
