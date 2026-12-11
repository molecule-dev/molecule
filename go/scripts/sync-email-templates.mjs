/** Bundle and verify the built-in transactional email template definitions. */

import {
  defaultTemplates,
  TEMPLATE_KEYS,
} from '../../packages/api/core/email-templates/src/defaults.ts'
import { syncData } from './sync-data.mjs'

const content = JSON.stringify({ keys: TEMPLATE_KEYS, templates: defaultTemplates }, null, 2) + '\n'
await syncData(new URL('../core/emailtemplates/defaults.json', import.meta.url), content)
console.log(`Checked ${Object.keys(defaultTemplates).length} transactional email templates.`)
