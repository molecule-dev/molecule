/**
 * Plausible secret definitions — self-registered at import time so the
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

/** Secret definitions required by the Plausible analytics bond. */
export const analyticsPlausibleSecretDefinitions: SecretDefinition[] = [
  {
    key: 'PLAUSIBLE_DOMAIN',
    description:
      'Plausible site domain — The domain you added the site under in Plausible (Sites → your site → Site settings → General), written exactly as it appears there, without https://.',
    helpUrl: 'https://plausible.io/sites',
    required: true,
    example: 'example.com',
  },
  {
    key: 'PLAUSIBLE_BASE_URL',
    description:
      'Plausible base URL — Optional. Only set for a self-hosted Plausible (Community Edition) instance or a proxy in front of Plausible; the default is Plausible Cloud.',
    helpUrl: 'https://plausible.io/docs/events-api',
    required: false,
    example: 'https://plausible.io',
    default: 'https://plausible.io',
  },
]

registerSecrets(analyticsPlausibleSecretDefinitions)
