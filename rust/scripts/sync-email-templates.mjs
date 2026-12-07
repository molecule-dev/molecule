/** Bundle the upstream English defaults and translation keys for Rust. */

import { readFile, writeFile } from 'node:fs/promises'

import {
  defaultTemplates,
  TEMPLATE_KEYS,
} from '../../packages/api/core/email-templates/src/defaults.ts'

const target = new URL('../crates/catalogs/data/email-templates.json', import.meta.url)
const content =
  JSON.stringify({ keys: TEMPLATE_KEYS, templates: defaultTemplates }, null, 2) + '\n'
if (process.argv.includes('--check')) {
  if ((await readFile(target, 'utf8')) !== content)
    throw new Error(
      'Stale Rust email templates. Run node rust/scripts/sync-email-templates.mjs.',
    )
} else {
  await writeFile(target, content, 'utf8')
}
console.log(`Checked ${Object.keys(defaultTemplates).length} transactional email templates.`)
