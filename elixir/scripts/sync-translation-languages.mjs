import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { formatJson } from '../reference/format.mjs'
const ts = createRequire(new URL('../reference/package.json', import.meta.url))('typescript')
const input = new URL(
  '../../packages/api/bonds/ai-translation/molecule/src/provider.ts',
  import.meta.url,
)
const file = new URL('../apps/molecule_core/priv/translation-languages.json', import.meta.url)
const source = ts.createSourceFile(
  'provider.ts',
  await readFile(input, 'utf8'),
  ts.ScriptTarget.Latest,
)
const codes = source.statements
  .filter(ts.isVariableStatement)
  .flatMap((s) => s.declarationList.declarations)
  .find((d) => d.name.getText(source) === 'LANGUAGE_CODES')?.initializer
assert(codes && ts.isArrayLiteralExpression(codes) && codes.elements.length)
const names = new Intl.DisplayNames(['en'], { type: 'language' })
const languages = codes.elements.map((node) => {
  assert(ts.isStringLiteral(node))
  return { language: node.text, name: names.of(node.text) ?? node.text }
})
const output = await formatJson(JSON.stringify(languages))
if (process.argv.includes('--check'))
  assert.equal(await readFile(file, 'utf8'), output, 'Hosted translation languages are stale')
else await writeFile(file, output)
console.log('Checked', languages.length, 'hosted translation languages.')
