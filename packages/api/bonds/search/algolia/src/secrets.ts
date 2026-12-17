/**
 * Algolia secret definitions — self-registered at import time so the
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

/** Secret definitions required by the Algolia search bond. */
export const searchAlgoliaSecretDefinitions: SecretDefinition[] = [
  {
    key: 'ALGOLIA_APP_ID',
    description:
      'Algolia application ID — Algolia dashboard → Settings → API Keys → Application ID.',
    helpUrl: 'https://dashboard.algolia.com/account/api-keys/all',
    required: true,
    example: 'A1B2C3D4E5',
  },
  {
    key: 'ALGOLIA_API_KEY',
    description:
      'Algolia API key — Algolia dashboard → Settings → API Keys. Use the Admin API key, or a key with the search, addObject, deleteObject, deleteIndex, settings and editSettings ACLs. Server-side only: never send it to a browser.',
    helpUrl: 'https://dashboard.algolia.com/account/api-keys/all',
    required: true,
    example: '0a1b2c3d....',
  },
  {
    key: 'ALGOLIA_BASE_URL',
    description:
      'Algolia base URL — Optional. Sends every request to this origin instead of https://<application ID>-dsn.algolia.net (reads) and https://<application ID>.algolia.net (writes). For a proxy or a test server.',
    helpUrl: 'https://www.algolia.com/doc/rest-api/search/',
    required: false,
    example: 'https://A1B2C3D4E5.algolia.net',
  },
]

registerSecrets(searchAlgoliaSecretDefinitions)
