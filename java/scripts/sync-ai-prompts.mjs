/** Extract prompts and guidance without running provider code. */
import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { format } from 'prettier'
const ts = createRequire(new URL('../reference/package.json', import.meta.url))('typescript')
const target = new URL('../core/src/main/resources/dev/molecule/ai-prompts.json', import.meta.url)
const result = {}
for (const [file, names] of [
  ['email-composer/src/index.ts', ['LENGTH_GUIDANCE', 'TONE_GUIDANCE', 'PROMPT_TEMPLATE']],
  ['quiz-generation/src/index.ts', ['GENERATE_PROMPT', 'GRADE_PROMPT']],
  ['moderation-pipeline/src/pipeline.ts', ['CLASSIFY_PROMPT']],
  ['rag-qa/src/pipeline.ts', ['DEFAULT_GROUND_PROMPT']],
  ['image-generation-pipeline/src/index.ts', ['DEFAULT_ENHANCE_SYSTEM']],
]) {
  const text = await readFile(new URL('../../packages/api/ai/' + file, import.meta.url), 'utf8')
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest)
  for (const name of names) {
    const value = source.statements
      .filter(ts.isVariableStatement)
      .flatMap((s) => s.declarationList.declarations)
      .find((d) => d.name.text === name)?.initializer
    if (!value) throw new Error('Missing prompt ' + name)
    if (ts.isStringLiteralLike(value)) result[name] = value.text
    else if (ts.isObjectLiteralExpression(value))
      result[name] = Object.fromEntries(
        value.properties.map((p) => {
          if (!ts.isPropertyAssignment(p) || !ts.isStringLiteralLike(p.initializer))
            throw new Error('Expected literal guidance')
          return [p.name.text, p.initializer.text]
        }),
      )
    else throw new Error('Unsupported prompt ' + name)
  }
}
const content = await format(JSON.stringify(result), { parser: 'json', printWidth: 100 })
if (process.argv.includes('--check')) {
  if ((await readFile(target, 'utf8')) !== content)
    throw new Error('Run node java/scripts/sync-ai-prompts.mjs')
} else await writeFile(target, content)
console.log('Checked ' + Object.keys(result).length + ' AI prompts and guidance tables.')
