import ts from 'typescript'
import { readFileSync } from 'node:fs'
import * as api from '@molecule/api-oauth'
const url = new URL('./types.d.ts', import.meta.resolve('@molecule/api-oauth'))
const file = ts.createSourceFile(
  'types.d.ts',
  readFileSync(url, 'utf8'),
  ts.ScriptTarget.Latest,
  true,
)
const types = {}
function describe(nodes) {
  return Object.fromEntries(
    nodes.map((n) => [n.name.getText(), [n.type.getText(), !!n.questionToken]]),
  )
}
for (const node of file.statements) {
  if (ts.isInterfaceDeclaration(node)) types[node.name.text] = describe(node.members)
  else if (ts.isTypeAliasDeclaration(node))
    types[node.name.text] = {
      args: describe(node.type.parameters),
      result: node.type.type.getText(),
    }
}
console.log(JSON.stringify({ runtime: Object.keys(api), types }))
