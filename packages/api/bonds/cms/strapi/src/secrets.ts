/**
 * Strapi secret definitions — self-registered at import time so the runtime
 * secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Strapi CMS bond. */
export const cmsStrapiSecretDefinitions: SecretDefinition[] = [
  {
    key: 'STRAPI_URL',
    description:
      'Public URL of your Strapi server, without /api (e.g. https://cms.example.com) — the address you open the Strapi admin at, minus /admin. The REST API is read at <STRAPI_URL>/api, and media stored by Strapi itself (/uploads/…) gets absolute URLs on this address, so use the address browsers can reach. Must be https (http only for a private-network host).',
    helpUrl: 'https://docs.strapi.io/cms/api/rest',
    required: true,
    pattern: '^https?://\\S+$',
    example: 'https://cms.example.com',
  },
  {
    key: 'STRAPI_API_TOKEN',
    description:
      'Strapi API token — Optional for published reads the Public role may already make; required for preview: true (draft reads). Strapi admin → Settings → API Tokens → Create new API Token, type Read-only (or Custom with find/findOne on your content types, plus Upload find for getAsset). Server-side only: never send it to the browser.',
    helpUrl: 'https://docs.strapi.io/cms/features/api-tokens',
    required: false,
    example: '6f1c2b0e9a....',
  },
  {
    key: 'STRAPI_BASE_URL',
    description:
      'Strapi REST API base URL — Optional. Replaces <STRAPI_URL>/api for API requests only: a private address of the same server (http://strapi:1337/api in Docker Compose), a custom REST prefix (api.rest.prefix), an egress proxy or a test double. Media URLs still use STRAPI_URL. Must be https (http only for a private-network host).',
    helpUrl: 'https://docs.strapi.io/cms/configurations/api',
    required: false,
    pattern: '^https?://\\S+$',
    example: 'http://strapi:1337/api',
  },
]

registerSecrets(cmsStrapiSecretDefinitions)
