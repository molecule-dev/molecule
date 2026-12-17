/**
 * Loops email-marketing secret definitions — self-registered at import time
 * so the runtime secrets registry (`@molecule/api-secrets`) can drive
 * boot-time configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Loops email-marketing bond. */
export const emailMarketingLoopsSecretDefinitions: SecretDefinition[] = [
  {
    key: 'LOOPS_API_KEY',
    description:
      'Loops API key — Loops → Settings → API → Generate key (it is shown once). Loops has no test mode: use a separate Loops team for development. Server-side only: never send it to the browser.',
    helpUrl: 'https://loops.so/docs/api-reference/intro',
    required: true,
    example: 'your-loops-api-key',
  },
  {
    key: 'LOOPS_BASE_URL',
    description:
      'Loops API root — Optional. Replaces https://app.loops.so/api/v1 (an egress proxy or a test double); /contacts/… and /events/… paths are appended, so include the /api/v1 path.',
    helpUrl: 'https://loops.so/docs/api-reference/intro',
    required: false,
    example: 'https://app.loops.so/api/v1',
  },
]

registerSecrets(emailMarketingLoopsSecretDefinitions)
