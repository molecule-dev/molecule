/** Bundle the original AI model catalog and verify that the Ruby data stays current. */

import { format } from 'prettier'
import { readFile, writeFile } from 'node:fs/promises'

import { MODELS } from '../../packages/api/resources/ai-models/src/models.ts'

const target = new URL('../data/ai_model_catalog.json', import.meta.url)
const content = await format(JSON.stringify(MODELS, null, 2), { parser: 'json', printWidth: 100 })
if (process.argv.includes('--check')) {
  if ((await readFile(target, 'utf8')) !== content)
    throw new Error('Stale Ruby AI model catalog. Run node ruby/scripts/sync-ai-models.mjs.')
} else {
  await writeFile(target, content, 'utf8')
}
console.log(`Checked ${MODELS.length} AI model definitions.`)
