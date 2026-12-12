/** Bundle the upstream English defaults and translation keys for PHP. */
import {
  defaultTemplates,
  TEMPLATE_KEYS,
} from '../../packages/api/core/email-templates/src/defaults.ts'

import { sync } from './lib/catalog.mjs'

await sync('email-templates.json', { keys: TEMPLATE_KEYS, templates: defaultTemplates })
console.log(`Checked ${Object.keys(defaultTemplates).length} transactional email templates.`)
