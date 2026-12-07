/** Bundle the original AI model catalog and verify that the Rust data stays current. */

import { readFile, writeFile } from 'node:fs/promises'

import { MODELS } from '../../packages/api/resources/ai-models/src/models.ts'

const target = new URL('../crates/catalogs/data/ai-models.json', import.meta.url)
const content = JSON.stringify(MODELS, null, 2) + '\n'
if (process.argv.includes('--check')) {
  if ((await readFile(target, 'utf8')) !== content)
    throw new Error('Stale Rust AI model catalog. Run node rust/scripts/sync-ai-models.mjs.')
} else {
  await writeFile(target, content, 'utf8')
}
console.log(`Checked ${MODELS.length} AI model definitions.`)
