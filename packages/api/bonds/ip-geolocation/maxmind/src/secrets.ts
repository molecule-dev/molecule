/**
 * MaxMind secret definitions — self-registered at import time so the runtime
 * secrets registry (`@molecule/api-secrets`) can drive boot-time configuration
 * reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the MaxMind IP geolocation bond. */
export const ipGeolocationMaxMindSecretDefinitions: SecretDefinition[] = [
  {
    key: 'MAXMIND_ACCOUNT_ID',
    description:
      'MaxMind account ID — the number shown at maxmind.com → Account → Manage License Keys. Server-side only; it is half of the HTTP Basic credentials.',
    helpUrl: 'https://www.maxmind.com/en/accounts/current/license-key',
    required: true,
    pattern: '^\\s*\\d+\\s*$',
    example: '123456',
  },
  {
    key: 'MAXMIND_LICENSE_KEY',
    description:
      'MaxMind license key — maxmind.com → Account → Manage License Keys → Generate new license key. Server-side only: it spends your web service credits, so never send it to the browser.',
    helpUrl: 'https://www.maxmind.com/en/accounts/current/license-key',
    required: true,
    example: 'AbCdEf0123456789',
  },
  {
    key: 'MAXMIND_ENDPOINT',
    description:
      'MaxMind web service to query — Optional. city (default), country (cheaper, country fields only) or insights (city fields plus risk data, GeoIP2 only).',
    helpUrl: 'https://dev.maxmind.com/geoip/docs/web-services',
    required: false,
    pattern: '^\\s*(?:city|country|insights)?\\s*$',
    default: 'city',
    example: 'city',
  },
  {
    key: 'MAXMIND_BASE_URL',
    description:
      'MaxMind web service base URL — Optional. https://geoip.maxmind.com (default, GeoIP2), https://geolite.info (free GeoLite2: country and city only), https://sandbox.maxmind.com, or an egress proxy; /geoip/v2.1/<endpoint>/<ip> is appended.',
    helpUrl: 'https://dev.maxmind.com/geoip/docs/web-services',
    required: false,
    default: 'https://geoip.maxmind.com',
    example: 'https://geolite.info',
  },
]

registerSecrets(ipGeolocationMaxMindSecretDefinitions)
