/**
 * Ghost secret definitions — self-registered at import time so the runtime
 * secrets registry (`@molecule/api-secrets`) can drive boot-time configuration
 * reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Ghost CMS bond. */
export const cmsGhostSecretDefinitions: SecretDefinition[] = [
  {
    key: 'GHOST_URL',
    description:
      'Ghost site URL (the API URL of your Admin domain), e.g. https://example.ghost.io — Ghost Admin → Settings → Integrations → Add custom integration → API URL. The bond reads the Content API at <GHOST_URL>/ghost/api/content. Must be https (http only for localhost).',
    helpUrl: 'https://docs.ghost.org/content-api',
    required: true,
    pattern: '^https?://',
    example: 'https://example.ghost.io',
  },
  {
    key: 'GHOST_CONTENT_API_KEY',
    description:
      'Ghost Content API key (26 hex characters; read-only access to published content) — Ghost Admin → Settings → Integrations → your custom integration → Content API key. Never the Admin API key (id:secret).',
    helpUrl: 'https://docs.ghost.org/content-api',
    required: true,
    pattern: '^[0-9a-f]{26}$',
    example: '22444f78447824223cefc48062',
  },
  {
    key: 'GHOST_BASE_URL',
    description:
      'Ghost Content API base URL — Optional. Replaces <GHOST_URL>/ghost/api/content (an egress proxy or a test double); /<resource>/ is appended. Must be https (http only for localhost).',
    helpUrl: 'https://docs.ghost.org/content-api',
    required: false,
    example: 'https://example.ghost.io/ghost/api/content',
  },
]

registerSecrets(cmsGhostSecretDefinitions)
