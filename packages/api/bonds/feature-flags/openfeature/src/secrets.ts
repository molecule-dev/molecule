/**
 * OpenFeature (OFREP) secret definitions — self-registered at import time so
 * the runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the OpenFeature (OFREP) feature flags bond. */
export const featureFlagsOpenfeatureSecretDefinitions: SecretDefinition[] = [
  {
    key: 'OPENFEATURE_BASE_URL',
    description:
      'OpenFeature OFREP base URL — The root URL of your OFREP-compatible flag backend (flagd, GO Feature Flag, Flipt or a vendor OFREP endpoint), without the /ofrep/v1 path.',
    helpUrl: 'https://openfeature.dev/docs/reference/other-technologies/ofrep/',
    required: true,
    example: 'https://flags.example.com',
  },
  {
    key: 'OPENFEATURE_API_KEY',
    description:
      'OpenFeature OFREP API key — Optional. The token or API key your flag backend issues; sent as a Bearer token unless OPENFEATURE_AUTH_SCHEME is api-key. Leave unset for a backend without auth.',
    helpUrl: 'https://openfeature.dev/docs/reference/other-technologies/ofrep/',
    required: false,
    example: 'my-flag-backend-key',
  },
  {
    key: 'OPENFEATURE_AUTH_SCHEME',
    description:
      'OpenFeature OFREP auth scheme — Optional. How OPENFEATURE_API_KEY is sent: bearer (the default, Authorization: Bearer <key>) or api-key (X-API-Key: <key>).',
    helpUrl: 'https://openfeature.dev/docs/reference/other-technologies/ofrep/',
    required: false,
    example: 'bearer',
  },
]

registerSecrets(featureFlagsOpenfeatureSecretDefinitions)
