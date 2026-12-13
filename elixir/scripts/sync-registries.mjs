import { createRequire } from 'node:module'
import { readFileSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { formatJson } from '../reference/format.mjs'
const ts = createRequire(new URL('../reference/package.json', import.meta.url))('typescript')
const packages =
  'agent-run ai-embeddings ai-image-generation ai-speech ai-translation ai-vector-store ai-video-generation code-sandbox ocr web-search channel ai ai-agents ai-classification ai-decisions ai-rag ai-summarization moderation project-archive paracrine staging model-hosting'.split(
    ' ',
  )
const output = new URL('../apps/molecule_core/priv/registries.json', import.meta.url)
const profiles = {}
for (const dir of packages) {
  const root = new URL('../../packages/api/core/' + dir + '/', import.meta.url)
  const read = (path) => readFileSync(new URL(path, root), 'utf8')
  const { name } = JSON.parse(read('package.json'))
  const src = read('src/provider.ts')
  const type = src.match(/const (?:PARACRINE_)?BOND_TYPE = '(.+?)'/)[1]
  const file = ts.createSourceFile('types.ts', read('src/types.ts'), ts.ScriptTarget.Latest, true)
  const contract = file.statements.find(
    (s) => ts.isInterfaceDeclaration(s) && /(Provider|StagingDriver)$/.test(s.name.text),
  )
  assert(contract, name)
  const methods = contract.members
    .filter(ts.isMethodSignature)
    .map((m) => ({ name: m.name.text, arity: m.parameters.length, optional: !!m.questionToken }))
  const errors = []
  const provider = ts.createSourceFile('provider.ts', src, ts.ScriptTarget.Latest, true)
  const collect = (n) => {
    if (ts.isStringLiteral(n) && n.text.includes('provider not configured.')) errors.push(n.text)
    ts.forEachChild(n, collect)
  }
  collect(provider)
  if (!['paracrine', 'staging'].includes(dir)) assert.equal(errors.length, 1, dir)
  profiles[dir] = {
    name,
    type,
    methods,
    missing: errors[0],
    named: src.includes('function getAllProviders('),
    required: /^expectBond\(BOND_TYPE\)/m.test(src),
  }
}
const content = await formatJson(JSON.stringify(profiles))
if (process.argv.includes('--check'))
  assert(readFileSync(output, 'utf8') === content, 'Stale provider registry definitions')
else writeFileSync(output, content)
console.log('Checked', packages.length, 'provider registries.')
