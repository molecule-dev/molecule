/**
 * Sanity secret definitions — self-registered at import time so the runtime
 * secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Sanity CMS bond. */
export const cmsSanitySecretDefinitions: SecretDefinition[] = [
  {
    key: 'SANITY_PROJECT_ID',
    description:
      'Sanity project ID — sanity.io/manage → your project (shown under the project name), or projectId in sanity.config.ts.',
    helpUrl: 'https://www.sanity.io/manage',
    required: true,
    pattern: '^[a-z0-9-]{1,64}$',
    example: 'abc123de',
  },
  {
    key: 'SANITY_DATASET',
    description:
      'Sanity dataset name — Optional, defaults to production. sanity.io/manage → your project → Datasets.',
    helpUrl: 'https://www.sanity.io/docs/content-lake/datasets',
    required: false,
    pattern: '^[a-z0-9_-]{1,64}$',
    example: 'production',
    default: 'production',
  },
  {
    key: 'SANITY_API_TOKEN',
    description:
      'Sanity API token with Viewer rights — Optional for public datasets; required for private datasets and for preview: true (draft reads). sanity.io/manage → your project → API → Tokens → Add API token. Server-side only: never send it to the browser.',
    helpUrl: 'https://www.sanity.io/docs/content-lake/http-auth',
    required: false,
    example: 'skAbc123....',
  },
  {
    key: 'SANITY_API_VERSION',
    description:
      'Sanity API version date — Optional, defaults to 2025-01-01. A date (YYYY-MM-DD, 2021-03-25 or later) or X for the experimental API.',
    helpUrl: 'https://www.sanity.io/docs/content-lake/api-versioning',
    required: false,
    pattern: '^v?(\\d{4}-\\d{2}-\\d{2}|X)$',
    example: '2025-01-01',
    default: '2025-01-01',
  },
  {
    key: 'SANITY_BASE_URL',
    description:
      'Sanity API base URL — Optional. Replaces https://<project>.apicdn.sanity.io (and https://<project>.api.sanity.io for preview), e.g. an egress proxy or a test double; /v<version>/data/query/<dataset> is appended. Must be https (http only for localhost).',
    helpUrl: 'https://www.sanity.io/docs/content-lake/http-urls',
    required: false,
    example: 'https://abc123de.apicdn.sanity.io',
  },
]

registerSecrets(cmsSanitySecretDefinitions)
