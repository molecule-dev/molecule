/**
 * Segment secret definitions — self-registered at import time so the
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

/** Secret definitions required by the Segment analytics bond. */
export const analyticsSegmentSecretDefinitions: SecretDefinition[] = [
  {
    key: 'SEGMENT_WRITE_KEY',
    description:
      'Segment write key — Segment → Connections → Sources → your HTTP API (or Node.js) source → Settings → API Keys → Write Key.',
    helpUrl: 'https://segment.com/docs/connections/find-writekey/',
    required: true,
    example: 'aBcD1234eFgH5678iJkL9012mNoP3456',
  },
  {
    key: 'SEGMENT_BASE_URL',
    description:
      'Segment API base URL — Optional. Tracking API origin plus /v1; set https://events.eu1.segmentapis.com/v1 for an EU workspace.',
    helpUrl: 'https://segment.com/docs/connections/sources/catalog/libraries/server/http-api/',
    required: false,
    example: 'https://events.eu1.segmentapis.com/v1',
    default: 'https://api.segment.io/v1',
  },
]

registerSecrets(analyticsSegmentSecretDefinitions)
