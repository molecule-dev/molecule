/**
 * Firecrawl secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions read by the Firecrawl web search bond. */
export const webSearchFirecrawlSecretDefinitions: SecretDefinition[] = [
  {
    key: 'FIRECRAWL_API_KEY',
    description:
      'Firecrawl API key — Firecrawl dashboard → API Keys → copy the key (it starts with fc-).',
    helpUrl: 'https://www.firecrawl.dev/app/api-keys',
    required: true,
    example: 'fc-...',
  },
  {
    key: 'FIRECRAWL_BASE_URL',
    description:
      'Firecrawl API base URL — Optional. Set it only for a self-hosted Firecrawl or a proxy, including the /v1 path; defaults to https://api.firecrawl.dev/v1.',
    helpUrl: 'https://docs.firecrawl.dev',
    required: false,
    example: 'http://localhost:3002/v1',
  },
]

registerSecrets(webSearchFirecrawlSecretDefinitions)
