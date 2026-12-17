/**
 * Upstash Vector secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Content follows the fleet formula (`<Label> — <instructions>`, setup URL,
 * example) so packages sharing a key register byte-identical definitions and
 * registration order never matters.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions required by the Upstash Vector store bond. */
export const aiVectorStoreUpstashSecretDefinitions: SecretDefinition[] = [
  {
    key: 'UPSTASH_VECTOR_REST_URL',
    description:
      'Upstash Vector REST URL — Upstash Console → Vector → your index → Connect → UPSTASH_VECTOR_REST_URL. Each index has its own endpoint; create the index with the dimension your embedding model outputs.',
    helpUrl: 'https://console.upstash.com/vector',
    required: true,
    example: 'https://your-index-12345-us1-vector.upstash.io',
  },
  {
    key: 'UPSTASH_VECTOR_REST_TOKEN',
    description:
      'Upstash Vector REST token — Upstash Console → Vector → your index → Connect → UPSTASH_VECTOR_REST_TOKEN (the read-write token, not the read-only one).',
    helpUrl: 'https://console.upstash.com/vector',
    required: true,
    example: 'your-upstash-vector-rest-token',
  },
]

registerSecrets(aiVectorStoreUpstashSecretDefinitions)
