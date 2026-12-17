/**
 * OpenRouter secret definitions — self-registered at import time so the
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

/** Secret definitions read by the OpenRouter AI bond. */
export const aiOpenrouterSecretDefinitions: SecretDefinition[] = [
  {
    key: 'OPENROUTER_API_KEY',
    description: 'OpenRouter API key — Create a key on the OpenRouter Keys page (Settings → Keys).',
    helpUrl: 'https://openrouter.ai/settings/keys',
    required: true,
    example: 'sk-or-v1-...',
  },
  {
    key: 'OPENROUTER_MODEL',
    description:
      'OpenRouter default model — Optional. A model id from the OpenRouter models page (vendor/model), used when a request names no model.',
    helpUrl: 'https://openrouter.ai/models',
    required: false,
    example: 'openai/gpt-4o-mini',
  },
  {
    key: 'OPENROUTER_SITE_URL',
    description:
      "OpenRouter site URL — Optional. Your app's public URL, sent as the HTTP-Referer header so requests are attributed to your app on OpenRouter.",
    helpUrl: 'https://openrouter.ai/docs/quickstart',
    required: false,
    example: 'https://example.com',
  },
  {
    key: 'OPENROUTER_APP_NAME',
    description:
      "OpenRouter app name — Optional. Your app's name, sent as the X-Title header so requests are attributed to your app on OpenRouter.",
    helpUrl: 'https://openrouter.ai/docs/quickstart',
    required: false,
    example: 'My App',
  },
  {
    key: 'OPENROUTER_BASE_URL',
    description:
      'OpenRouter API base URL — Optional. Replaces https://openrouter.ai/api/v1 when requests go through a proxy or gateway.',
    helpUrl: 'https://openrouter.ai/docs/quickstart',
    required: false,
    example: 'https://openrouter.ai/api/v1',
  },
]

registerSecrets(aiOpenrouterSecretDefinitions)
