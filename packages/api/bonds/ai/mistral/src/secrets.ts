/**
 * Mistral secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Content is derived MECHANICALLY from this package's mlcl registry secrets
 * entry (label/instructions/setupUrl/example) via the fleet formula, so
 * packages sharing a key register byte-identical definitions and
 * registration order never matters.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions required by the Mistral AI bond. */
export const aiMistralSecretDefinitions: SecretDefinition[] = [
  {
    key: 'MISTRAL_API_KEY',
    description: 'Mistral API key — Create an API key in the Mistral console (API Keys page).',
    helpUrl: 'https://console.mistral.ai/api-keys',
    required: true,
    example: 'abc123...',
  },
  {
    key: 'MISTRAL_MODEL',
    description:
      'Mistral default model — Optional. The model id used when a chat call names none; defaults to mistral-medium-latest.',
    helpUrl: 'https://docs.mistral.ai/getting-started/models/models_overview/',
    required: false,
    example: 'mistral-large-latest',
  },
  {
    key: 'MISTRAL_BASE_URL',
    description:
      'Mistral API base URL — Optional. Set it only to route through a proxy or gateway; keep the /v1 segment. Defaults to https://api.mistral.ai/v1.',
    helpUrl: 'https://docs.mistral.ai/api/',
    required: false,
    example: 'https://api.mistral.ai/v1',
  },
]

registerSecrets(aiMistralSecretDefinitions)
