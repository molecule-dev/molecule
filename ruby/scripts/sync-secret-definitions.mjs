/** Read only static public configuration metadata. Never import a provider or load environment values. */
import ts from 'typescript'
import { readFile, writeFile } from 'node:fs/promises'
import { format } from 'prettier'

function literal(node) {
  if (ts.isStringLiteralLike(node)) return node.text
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
    return literal(node.left) + literal(node.right)
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(literal)
  if (ts.isObjectLiteralExpression(node))
    return Object.fromEntries(
      node.properties.map((field) => [field.name.text, literal(field.initializer)]),
    )
  throw new Error('Unsupported declaration in ' + node.getSourceFile().fileName)
}
async function definitions(source, file, pattern) {
  const url = new URL('../../' + source + '/src/' + file, import.meta.url)
  const text = await readFile(url, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!text) return
  const tree = ts.createSourceFile(url.pathname, text, ts.ScriptTarget.Latest, true)
  for (const statement of tree.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const item of statement.declarationList.declarations) {
      if (pattern.test(item.name.text)) return literal(item.initializer)
    }
  }
  throw new Error('Missing definitions in ' + url.pathname)
}
const inventory = JSON.parse(await readFile(new URL('../parity.json', import.meta.url), 'utf8'))
const common = await definitions(
  inventory['@molecule/api-secrets'].source,
  'registry.ts',
  /^COMMON_SECRETS$/,
)
const packages = {}
for (const [name, entry] of Object.entries(inventory)) {
  if (entry.group !== 'bonds') continue
  const data = await definitions(entry.source, 'secrets.ts', /SecretDefinitions$/)
  if (data) packages[name] = data
}
const content = await format(JSON.stringify({ common, packages }), {
  parser: 'json',
  printWidth: 100,
})
const target = new URL('../data/secret_definitions.json', import.meta.url)
if (process.argv.includes('--check')) {
  if ((await readFile(target, 'utf8')) !== content)
    throw new Error('Refresh Ruby secret definitions')
} else await writeFile(target, content)
console.log('Checked public secret definitions for ' + Object.keys(packages).length + ' bonds.')
