/** Bundle the original AI model catalog and verify that the Python data stays current. */

import { readFile, writeFile } from 'node:fs/promises'

import { MODELS } from '../../packages/api/resources/ai-models/src/models.ts'

const target = new URL('../src/molecule_api/ai_model_catalog.json', import.meta.url)
const content = JSON.stringify(MODELS, null, 2) + '\n'
if (process.argv.includes('--check')) {
  if ((await readFile(target, 'utf8')) !== content)
    throw new Error('Stale Python AI model catalog. Run node python/scripts/sync-ai-models.mjs.')
} else {
  await writeFile(target, content, 'utf8')
}
console.log(`Checked ${MODELS.length} AI model definitions.`)
