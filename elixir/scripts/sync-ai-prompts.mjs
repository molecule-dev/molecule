import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { formatJson } from '../reference/format.mjs'
const ts = createRequire(new URL('../reference/package.json', import.meta.url))('typescript')
const prompts = {}
for (const [pkg, names] of Object.entries({
  'image-generation-pipeline': ['DEFAULT_ENHANCE_SYSTEM'],
  'email-composer': ['LENGTH_GUIDANCE', 'TONE_GUIDANCE', 'PROMPT_TEMPLATE'],
  'moderation-pipeline': ['CLASSIFY_PROMPT'],
  'quiz-generation': ['GENERATE_PROMPT', 'GRADE_PROMPT'],
})) {
  const path = new URL(
    '../../packages/api/ai/' +
      pkg +
      (pkg === 'moderation-pipeline' ? '/src/pipeline.ts' : '/src/index.ts'),
    import.meta.url,
  )
  const src = ts.createSourceFile(
    path.pathname,
    readFileSync(path, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
  for (const node of src.statements.filter(ts.isVariableStatement)) {
    for (const { name, initializer } of node.declarationList.declarations) {
      if (!names.includes(name.text)) continue
      if (ts.isStringLiteralLike(initializer)) prompts[name.text] = initializer.text
      else {
        assert(ts.isObjectLiteralExpression(initializer))
        prompts[name.text] = Object.fromEntries(
          initializer.properties.map((p) => {
            assert(ts.isPropertyAssignment(p) && ts.isStringLiteralLike(p.initializer))
            return [p.name.text, p.initializer.text]
          }),
        )
      }
    }
  }
  for (const name of names) assert(prompts[name])
}
const ocrFile = new URL('../../packages/api/bonds/ocr/llm/src/prompt.ts', import.meta.url)
const source = ts.createSourceFile(
  ocrFile.pathname,
  readFileSync(ocrFile, 'utf8'),
  ts.ScriptTarget.Latest,
  true,
)
const system = source.statements.find(
  (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'systemPrompt',
)
const array = system.body.statements[0].expression.expression.expression
assert(ts.isArrayLiteralExpression(array) && ts.isSpreadElement(array.elements.at(-1)))
prompts.OCR_SYSTEM = array.elements.slice(0, -1).map((node) => {
  assert(ts.isStringLiteral(node))
  return node.text
})
const path = new URL('../apps/molecule_core/priv/ai-prompts.json', import.meta.url)
const output = await formatJson(JSON.stringify(prompts))
if (process.argv.includes('--check'))
  assert.equal(readFileSync(path, 'utf8'), output, 'Stale AI prompt templates')
else writeFileSync(path, output)
