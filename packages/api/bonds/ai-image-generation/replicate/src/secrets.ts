/**
 * Replicate image generation secret definitions — self-registered at import
 * time so the runtime secrets registry (`@molecule/api-secrets`) can drive
 * boot-time configuration reports and actionable "not configured" errors.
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

/** Secret definitions used by the Replicate image generation bond. */
export const aiImageGenerationReplicateSecretDefinitions: SecretDefinition[] = [
  {
    key: 'REPLICATE_API_TOKEN',
    description: 'Replicate API token — Replicate → Account settings → API tokens → Create token.',
    helpUrl: 'https://replicate.com/account/api-tokens',
    required: true,
    example: 'r8_...',
  },
  {
    key: 'REPLICATE_IMAGE_MODEL',
    description:
      'Replicate image model — Optional. An "owner/name" model (or "owner/name:version") from replicate.com; defaults to black-forest-labs/flux-schnell.',
    helpUrl: 'https://replicate.com/collections/text-to-image',
    required: false,
    example: 'black-forest-labs/flux-schnell',
  },
  {
    key: 'REPLICATE_BASE_URL',
    description:
      'Replicate API base URL — Optional. Override only for a proxy or gateway; include the /v1 path. Defaults to https://api.replicate.com/v1.',
    helpUrl: 'https://replicate.com/docs/reference/http',
    required: false,
    example: 'https://api.replicate.com/v1',
  },
]

registerSecrets(aiImageGenerationReplicateSecretDefinitions)
