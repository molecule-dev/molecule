/**
 * Google Analytics 4 secret definitions — self-registered at import time so the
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

/** Secret definitions required by the Google Analytics 4 analytics bond. */
export const analyticsGa4SecretDefinitions: SecretDefinition[] = [
  {
    key: 'GA4_MEASUREMENT_ID',
    description:
      'Google Analytics 4 measurement ID — Google Analytics → Admin → Data streams → your web stream → Measurement ID. It starts with G- (not the numeric Stream ID, not a UA- property ID).',
    helpUrl: 'https://analytics.google.com/analytics/web/',
    required: true,
    example: 'G-XXXXXXXXXX',
  },
  {
    key: 'GA4_API_SECRET',
    description:
      'Google Analytics 4 Measurement Protocol API secret — Google Analytics → Admin → Data streams → your web stream → Measurement Protocol API secrets → Create, then copy the Secret value.',
    helpUrl: 'https://analytics.google.com/analytics/web/',
    required: true,
    example: 'your-api-secret',
  },
  {
    key: 'GA4_BASE_URL',
    description:
      'Google Analytics 4 base URL — Optional. The origin events are sent to. Set https://region1.google-analytics.com to collect in the EU, or the origin of your server-side Tag Manager container.',
    helpUrl: 'https://developers.google.com/analytics/devguides/collection/protocol/ga4/reference',
    required: false,
    example: 'https://region1.google-analytics.com',
  },
]

registerSecrets(analyticsGa4SecretDefinitions)
