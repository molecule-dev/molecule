/**
 * Exa Search secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions read by the Exa web search bond. */
export const webSearchExaSecretDefinitions: SecretDefinition[] = [
  {
    key: 'EXA_API_KEY',
    description:
      'Exa API key — Exa dashboard → API Keys → Create Key (each search is billed per request to the Exa account).',
    helpUrl: 'https://dashboard.exa.ai/api-keys',
    required: true,
    example: 'your-exa-api-key',
  },
  {
    key: 'EXA_BASE_URL',
    description:
      'Exa API base URL — Optional. Set only to route Exa calls through a proxy you control; defaults to https://api.exa.ai. The API key is sent to this host.',
    helpUrl: 'https://exa.ai/docs/search/quickstart',
    required: false,
    example: 'https://api.exa.ai',
  },
]

registerSecrets(webSearchExaSecretDefinitions)
