import { format } from 'prettier'
/** Bundle the upstream English defaults and translation keys for Java. */

import { readFile, writeFile } from 'node:fs/promises'

import {
  defaultTemplates,
  TEMPLATE_KEYS,
} from '../../packages/api/core/email-templates/src/defaults.ts'

const target = new URL(
  '../core/src/main/resources/dev/molecule/email-templates.json',
  import.meta.url,
)
const content = await format(
  JSON.stringify({ keys: TEMPLATE_KEYS, templates: defaultTemplates }, null, 2) + '\n',
  { parser: 'json', printWidth: 100 },
)
if (process.argv.includes('--check')) {
  if ((await readFile(target, 'utf8')) !== content) {
    throw new Error('Stale Java email templates. Run node java/scripts/sync-email-templates.mjs.')
  }
} else {
  await writeFile(target, content, 'utf8')
}
console.log(`Checked ${Object.keys(defaultTemplates).length} transactional email templates.`)
