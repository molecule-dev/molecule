/**
 * Ably secret definitions — self-registered at import time so the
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

/** Secret definitions required by the Ably realtime bond. */
export const realtimeAblySecretDefinitions: SecretDefinition[] = [
  {
    key: 'ABLY_API_KEY',
    description:
      'Ably API key — Ably dashboard → your app → API Keys. Copy the whole key (app ID, key ID and secret in one string). Server-side only: never send it to a browser.',
    helpUrl: 'https://ably.com/dashboard',
    required: true,
    example: 'aBcDeF.GhIjKl:....',
  },
  {
    key: 'ABLY_BASE_URL',
    description:
      'Ably base URL — Optional. Sends every request to this origin instead of https://rest.ably.io. For a custom Ably environment, a proxy or a test server.',
    helpUrl: 'https://ably.com/docs/api/rest-api',
    required: false,
    example: 'https://rest.ably.io',
  },
]

registerSecrets(realtimeAblySecretDefinitions)
