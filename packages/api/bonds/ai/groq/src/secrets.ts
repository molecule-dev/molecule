/**
 * Groq secret definitions — self-registered at import time so the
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

/** Secret definitions required by the Groq AI bond. */
export const aiGroqSecretDefinitions: SecretDefinition[] = [
  {
    key: 'GROQ_API_KEY',
    description: 'Groq API key — Create an API key in the Groq console (API Keys page).',
    helpUrl: 'https://console.groq.com/keys',
    required: true,
    example: 'gsk_...',
  },
  {
    key: 'GROQ_MODEL',
    description:
      'Groq default model — Optional. A model id from the Groq models page, used when a request names no model.',
    helpUrl: 'https://console.groq.com/docs/models',
    required: false,
    example: 'openai/gpt-oss-120b',
  },
  {
    key: 'GROQ_BASE_URL',
    description:
      'Groq API base URL — Optional. Replaces https://api.groq.com/openai/v1 when requests go through a proxy or gateway.',
    helpUrl: 'https://console.groq.com/docs/openai',
    required: false,
    example: 'https://api.groq.com/openai/v1',
  },
]

registerSecrets(aiGroqSecretDefinitions)
