/** Bundle the upstream English defaults and translation keys for Ruby. */

import { format } from 'prettier'
import { readFile, writeFile } from 'node:fs/promises'

import {
  defaultTemplates,
  TEMPLATE_KEYS,
} from '../../packages/api/core/email-templates/src/defaults.ts'

const target = new URL('../data/default_email_templates.json', import.meta.url)
const content = await format(
  JSON.stringify({ keys: TEMPLATE_KEYS, templates: defaultTemplates }, null, 2),
  { parser: 'json', printWidth: 100 },
)
if (process.argv.includes('--check')) {
  if ((await readFile(target, 'utf8')) !== content)
    throw new Error('Stale Ruby email templates. Run node ruby/scripts/sync-email-templates.mjs.')
} else {
  await writeFile(target, content, 'utf8')
}
console.log(`Checked ${Object.keys(defaultTemplates).length} transactional email templates.`)
