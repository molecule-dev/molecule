/**
 * Weaviate secret definitions — self-registered at import time so the runtime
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

/** Secret definitions used by the Weaviate vector store bond. */
export const aiVectorStoreWeaviateSecretDefinitions: SecretDefinition[] = [
  {
    key: 'WEAVIATE_URL',
    description:
      'Weaviate URL — Optional. Your cluster REST endpoint with https:// (Weaviate Cloud → Clusters → your cluster → REST Endpoint). Defaults to http://localhost:8080 for a local Weaviate.',
    helpUrl: 'https://console.weaviate.cloud',
    required: false,
    example: 'https://abc123.c0.europe-west3.gcp.weaviate.cloud',
  },
  {
    key: 'WEAVIATE_API_KEY',
    description:
      'Weaviate API key — Optional for a local Weaviate without auth; required for Weaviate Cloud. Weaviate Cloud → Clusters → your cluster → API Keys → Create (Admin, so the bond can create classes).',
    helpUrl: 'https://console.weaviate.cloud',
    required: false,
    example: 'your-weaviate-api-key',
  },
]

registerSecrets(aiVectorStoreWeaviateSecretDefinitions)
