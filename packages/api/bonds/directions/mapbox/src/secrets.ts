/**
 * Mapbox directions secret definitions — self-registered at import time so
 * the runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * `MAPBOX_ACCESS_TOKEN` is byte-identical to the definition
 * `@molecule/api-geolocation-mapbox` registers, so the two bonds share one
 * key and registration order never matters.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Mapbox directions bond. */
export const directionsMapboxSecretDefinitions: SecretDefinition[] = [
  {
    key: 'MAPBOX_ACCESS_TOKEN',
    description:
      'Mapbox access token — Copy the default public token (or create a scoped one) from your Mapbox account.',
    helpUrl: 'https://account.mapbox.com/access-tokens/',
    required: true,
    example: 'pk.ey...',
  },
  {
    key: 'MAPBOX_BASE_URL',
    description:
      'Mapbox API base URL — Optional. Replaces https://api.mapbox.com (an egress proxy or a test double); must be https unless it points at this machine, because the access token travels in the query string.',
    helpUrl: 'https://docs.mapbox.com/api/navigation/directions/',
    required: false,
    example: 'https://api.mapbox.com',
  },
]

registerSecrets(directionsMapboxSecretDefinitions)
