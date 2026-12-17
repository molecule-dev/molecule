/**
 * Tavily secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions read by the Tavily web search bond. */
export const webSearchTavilySecretDefinitions: SecretDefinition[] = [
  {
    key: 'TAVILY_API_KEY',
    description:
      'Tavily API key — sign in at https://app.tavily.com and copy the key from the API Keys section (the free plan includes monthly credits); the key starts with tvly-.',
    helpUrl: 'https://app.tavily.com',
    required: true,
    example: 'tvly-...',
  },
  {
    key: 'TAVILY_BASE_URL',
    description:
      'Tavily API base URL — Optional. Override only to route through your own proxy or a local mock (the /search path is appended; plain http is accepted only for localhost). Defaults to https://api.tavily.com.',
    helpUrl: 'https://docs.tavily.com',
    required: false,
    example: 'https://api.tavily.com',
  },
]

registerSecrets(webSearchTavilySecretDefinitions)
