/** Mirror static templates from the TS pipelines without evaluating any application code. */
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
const require = createRequire(new URL('../reference/package.json', import.meta.url))
const JSON5 = require('json5')
const prettier = require('prettier')
const target = new URL('../Molecule.Core/AiPrompts.json', import.meta.url)
const prompts = {}
for (const [file, names] of Object.entries({
  'email-composer/src/index': ['PROMPT_TEMPLATE', 'TONE_GUIDANCE', 'LENGTH_GUIDANCE'],
  'quiz-generation/src/index': ['GENERATE_PROMPT', 'GRADE_PROMPT'],
  'rag-qa/src/pipeline': ['DEFAULT_GROUND_PROMPT'],
  'moderation-pipeline/src/pipeline': ['CLASSIFY_PROMPT'],
})) {
  const source = readFileSync(
    new URL('../../packages/api/ai/' + file + '.ts', import.meta.url),
    'utf8',
  )
  for (const name of names) {
    const part = source
      .split('const ' + name)[1]
      ?.split(' = ')
      .slice(1)
      .join(' = ')
    if (!part) throw new Error('Missing prompt ' + name)
    if (name.endsWith('_GUIDANCE'))
      prompts[name] = JSON5.parse(part.slice(0, part.indexOf('}') + 1))
    else {
      const template = part.split(String.fromCharCode(96))[1]
      if (!template || template.includes('$' + '{'))
        throw new Error('Expected static prompt ' + name)
      prompts[name] = template.replaceAll('\\\\', '\\')
    }
  }
}
const result = await prettier.format(JSON.stringify(prompts), { parser: 'json', printWidth: 100 })
if (process.argv.includes('--check')) {
  if (readFileSync(target, 'utf8') !== result)
    throw new Error('Run node scripts/sync-ai-prompts.mjs to update .NET prompt templates')
} else writeFileSync(target, result)
console.log('Checked ' + Object.keys(prompts).length + ' AI prompt and guidance tables.')

const hints = {}
for (const service of [
  'ai-decisions',
  'ai-image-generation',
  'ai-speech',
  'geolocation',
  'web-search',
  'uptime',
  'screenshots',
  'image',
  'web-content',
  'document-text',
  'ocr',
  'ai-embeddings',
  'ai-summarization',
  'moderation',
]) {
  const path = new URL(
    '../../packages/api/bonds/' +
      service +
      '/molecule/src/' +
      (service === 'moderation' ? 'classifier.ts' : 'provider.ts'),
    import.meta.url,
  )
  const content = readFileSync(path, 'utf8')
  const table = /const HINTS: Record<number, string> = (\{[\s\S]*?\n\})/.exec(content)
  if (!table) throw new Error('Missing hosted error hints for ' + service)
  hints[service] = JSON5.parse(table[1].replace(/^  ([0-9]+):/gm, '  "$1":'))
}
const hosted = new URL('../Molecule.Core/HostedHints.json', import.meta.url)
const rendered = await prettier.format(JSON.stringify(hints), { parser: 'json', printWidth: 100 })
if (process.argv.includes('--check')) {
  if (readFileSync(hosted, 'utf8') !== rendered)
    throw new Error('Run node scripts/sync-ai-prompts.mjs to update hosted error hints')
} else writeFileSync(hosted, rendered)
console.log('Checked hosted error messages for ' + Object.keys(hints).length + ' providers.')
