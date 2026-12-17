/**
 * Qdrant secret definitions — self-registered at import time so the runtime
 * secrets registry (`@molecule/api-secrets`) can drive boot-time configuration
 * reports and actionable "not configured" errors.
 *
 * Content follows the fleet formula (`<Label> — <instructions>`, setup URL,
 * example) so packages sharing a key register byte-identical definitions and
 * registration order never matters.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Qdrant vector store bond. */
export const aiVectorStoreQdrantSecretDefinitions: SecretDefinition[] = [
  {
    key: 'QDRANT_URL',
    description:
      'Qdrant URL — Optional. Your cluster REST endpoint with its port (Qdrant Cloud → Clusters → your cluster → Endpoint). Defaults to http://localhost:6333 for a local Qdrant.',
    helpUrl: 'https://cloud.qdrant.io',
    required: false,
    example: 'https://xyz-example.eu-central.aws.cloud.qdrant.io:6333',
  },
  {
    key: 'QDRANT_API_KEY',
    description:
      'Qdrant API key — Optional for a local Qdrant without auth; required for Qdrant Cloud. Qdrant Cloud → Clusters → your cluster → API Keys → Create.',
    helpUrl: 'https://cloud.qdrant.io',
    required: false,
    example: 'your-qdrant-api-key',
  },
]

registerSecrets(aiVectorStoreQdrantSecretDefinitions)
