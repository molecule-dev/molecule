/** Package the canonical translation instructions and supported language names. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { format } from 'prettier'
import ts from 'typescript'
import {
  languageName,
  systemPrompt,
} from '../../packages/api/bonds/ai-translation/llm/src/prompt.ts'
const src = new URL('../../packages/api/bonds/ai-translation/llm/src/provider.ts', import.meta.url)
const file = ts.createSourceFile('provider.ts', readFileSync(src, 'utf8'), ts.ScriptTarget.Latest)
const codes = file.statements
  .filter(ts.isVariableStatement)
  .flatMap((s) => s.declarationList.declarations)
  .find((d) => d.name.text === 'LANGUAGE_CODES').initializer
assert(ts.isArrayLiteralExpression(codes))
const names = Object.fromEntries(
  codes.elements.map((code) => {
    assert(ts.isStringLiteral(code))
    return [code.text, languageName(code.text)]
  }),
)
const rules = systemPrompt('de', 'en').split('\n').slice(1)
const json = await format(JSON.stringify({ names, rules }), { parser: 'json', printWidth: 100 })
const out = new URL('../data/translation.json', import.meta.url)
if (process.argv.includes('--check'))
  assert.equal(readFileSync(out, 'utf8'), json, 'Run sync-translation.mjs')
else writeFileSync(out, json)
