/**
 * Notion secret definitions — self-registered at import time so the runtime
 * secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Notion documents bond. */
export const documentsNotionSecretDefinitions: SecretDefinition[] = [
  {
    key: 'NOTION_API_KEY',
    description:
      'Notion integration secret — notion.so/profile/integrations → your internal integration → Internal Integration Secret (or an OAuth access token). Share each page or database with the integration (page ••• menu → Connections), or Notion answers as if it did not exist. Server-side only: never send it to the browser.',
    helpUrl: 'https://developers.notion.com/docs/authorization',
    required: true,
    example: 'ntn_...',
  },
  {
    key: 'NOTION_BASE_URL',
    description:
      'Notion API base URL — Optional, defaults to https://api.notion.com/v1. Replaces the whole base, version path included (an egress proxy or a test double); /pages, /blocks, … is appended. Must be https (http only for localhost).',
    helpUrl: 'https://developers.notion.com/reference/intro',
    required: false,
    example: 'https://api.notion.com/v1',
    default: 'https://api.notion.com/v1',
  },
]

registerSecrets(documentsNotionSecretDefinitions)
