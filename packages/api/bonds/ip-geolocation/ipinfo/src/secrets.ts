/**
 * IPinfo secret definitions — self-registered at import time so the runtime
 * secrets registry (`@molecule/api-secrets`) can drive boot-time configuration
 * reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the IPinfo IP geolocation bond. */
export const ipGeolocationIpinfoSecretDefinitions: SecretDefinition[] = [
  {
    key: 'IPINFO_TOKEN',
    description:
      'IPinfo access token — ipinfo.io dashboard → Token. Server-side only: it is sent as a Bearer header and spends your plan quota, so never send it to the browser.',
    helpUrl: 'https://ipinfo.io/account/token',
    required: true,
    example: '0123456789abcd',
  },
  {
    key: 'IPINFO_BASE_URL',
    description:
      'IPinfo API base URL — Optional. Replaces https://ipinfo.io (an egress proxy or a test double); /<ip> and /batch are appended.',
    helpUrl: 'https://ipinfo.io/developers',
    required: false,
    example: 'https://ipinfo.io',
  },
]

registerSecrets(ipGeolocationIpinfoSecretDefinitions)
