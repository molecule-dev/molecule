/**
 * Contentful secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Contentful CMS bond. */
export const cmsContentfulSecretDefinitions: SecretDefinition[] = [
  {
    key: 'CONTENTFUL_SPACE_ID',
    description:
      'Contentful space ID — Contentful web app → Settings → API keys → your key → Space ID.',
    helpUrl: 'https://www.contentful.com/developers/docs/references/authentication/',
    required: true,
    pattern: '^[A-Za-z0-9]{1,64}$',
    example: 'cfexampleapi',
  },
  {
    key: 'CONTENTFUL_ACCESS_TOKEN',
    description:
      'Contentful Content Delivery API access token (published content) — Contentful web app → Settings → API keys → your key → Content Delivery API - access token. Server-side only: never send it to the browser.',
    helpUrl: 'https://www.contentful.com/developers/docs/references/authentication/',
    required: true,
    example: 'b4c0n73n7fu1....',
  },
  {
    key: 'CONTENTFUL_PREVIEW_TOKEN',
    description:
      'Contentful Content Preview API access token — Optional; required for preview: true (draft reads). Contentful web app → Settings → API keys → your key → Content Preview API - access token. Server-side only.',
    helpUrl: 'https://www.contentful.com/developers/docs/references/content-preview-api/',
    required: false,
    example: 'e5e8d4c5c122....',
  },
  {
    key: 'CONTENTFUL_ENVIRONMENT',
    description:
      'Contentful environment ID — Optional, defaults to master. Contentful web app → Settings → Environments.',
    helpUrl: 'https://www.contentful.com/developers/docs/concepts/multiple-environments/',
    required: false,
    pattern: '^[A-Za-z0-9_.-]{1,64}$',
    example: 'master',
    default: 'master',
  },
  {
    key: 'CONTENTFUL_BASE_URL',
    description:
      'Contentful API base URL — Optional. Replaces both https://cdn.contentful.com and https://preview.contentful.com (an egress proxy or a test double); /spaces/<space>/environments/<env>/… is appended. Must be https (http only for localhost).',
    helpUrl: 'https://www.contentful.com/developers/docs/references/content-delivery-api/',
    required: false,
    example: 'https://cdn.contentful.com',
  },
]

registerSecrets(cmsContentfulSecretDefinitions)
