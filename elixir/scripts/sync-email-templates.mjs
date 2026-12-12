/** Bundle the upstream English defaults and translation keys for Elixir. */

import { readFile, writeFile } from 'node:fs/promises'
import { formatJson } from '../reference/format.mjs'

import {
  defaultTemplates,
  TEMPLATE_KEYS,
} from '../../packages/api/core/email-templates/src/defaults.ts'

const target = new URL('../apps/molecule_core/priv/email-templates.json', import.meta.url)
const content = await formatJson(
  JSON.stringify({ keys: TEMPLATE_KEYS, templates: defaultTemplates }, null, 2) + '\n',
)
if (process.argv.includes('--check')) {
  if ((await readFile(target, 'utf8')) !== content) {
    throw new Error(
      'Stale Elixir email templates. Run node elixir/scripts/sync-email-templates.mjs.',
    )
  }
} else {
  await writeFile(target, content, 'utf8')
}
console.log(`Checked ${Object.keys(defaultTemplates).length} transactional email templates.`)
