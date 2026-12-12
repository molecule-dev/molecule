import { readFileSync } from 'node:fs'
import ts from 'typescript'
const file = new URL('./types.d.ts', import.meta.resolve('@molecule/api-oauth'))
const ast = ts.createSourceFile(
  file.pathname,
  readFileSync(file, 'utf8'),
  ts.ScriptTarget.Latest,
  true,
)
const types = {}
for (const node of ast.statements) {
  if (ts.isInterfaceDeclaration(node)) {
    types[node.name.text] = Object.fromEntries(
      node.members.map((m) => [m.name.text, [m.type.getText(ast), Boolean(m.questionToken)]]),
    )
  } else if (ts.isTypeAliasDeclaration(node)) {
    types[node.name.text] = node.type.getText(ast)
  }
}
console.log(JSON.stringify(types))
