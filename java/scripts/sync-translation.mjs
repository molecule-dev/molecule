import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { format } from 'prettier'
const ts = createRequire(new URL('../reference/package.json', import.meta.url))('typescript')
const root = new URL('../../packages/api/bonds/ai-translation/llm/src/', import.meta.url)
const target = new URL(
  '../core/src/main/resources/dev/molecule/llm-translation.json',
  import.meta.url,
)
async function source(file) {
  return ts.createSourceFile(
    file,
    await readFile(new URL(file, root), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
}
function values(tree, name) {
  const decl = tree.statements
    .filter(ts.isVariableStatement)
    .flatMap((s) => s.declarationList.declarations)
    .find((d) => d.name.text === name)
  if (!decl || !ts.isArrayLiteralExpression(decl.initializer))
    throw new Error('Missing translation data ' + name)
  return decl.initializer.elements
}
function text(value) {
  if (!ts.isStringLiteralLike(value)) throw new Error('Expected literal translation data')
  return value.text
}
const languages = values(await source('provider.ts'), 'LANGUAGE_CODES').map(text)
const hosted = values(await source('../../molecule/src/provider.ts'), 'LANGUAGE_CODES').map(text)
const func = (await source('prompt.ts')).statements.find(
  (s) => ts.isFunctionDeclaration(s) && s.name.text === 'systemPrompt',
)
const [intro, ...lines] = values(func.body, 'lines')
if (!ts.isTemplateExpression(intro) || intro.templateSpans.length !== 3)
  throw new Error('Unexpected translation introduction')
const template =
  intro.head.text + intro.templateSpans.map((part, i) => '{' + i + '}' + part.literal.text).join('')
const output = await format(
  JSON.stringify({ languages, hosted, template, lines: lines.map(text) }),
  {
    parser: 'json',
    printWidth: 100,
  },
)
if (process.argv.includes('--check')) {
  if ((await readFile(target, 'utf8')) !== output)
    throw new Error('LLM translation languages or prompt changed')
} else await writeFile(target, output)
