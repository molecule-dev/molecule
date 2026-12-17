/**
 * fal.ai image generation secret definitions — self-registered at import time
 * so the runtime secrets registry (`@molecule/api-secrets`) can drive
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

/** Secret definitions used by the fal.ai image generation bond. */
export const aiImageGenerationFalSecretDefinitions: SecretDefinition[] = [
  {
    key: 'FAL_KEY',
    description: 'fal API key — Create a key with the API scope on the fal dashboard (Keys page).',
    helpUrl: 'https://fal.ai/dashboard/keys',
    required: true,
    example: '<key_id>:<key_secret>',
  },
  {
    key: 'FAL_IMAGE_MODEL',
    description:
      'fal image model — Optional. The fal endpoint id used for text-to-image; defaults to fal-ai/flux/schnell.',
    helpUrl: 'https://fal.ai/models',
    required: false,
    example: 'fal-ai/flux/dev',
  },
  {
    key: 'FAL_BASE_URL',
    description:
      'fal API base URL — Optional. Override only for a proxy or gateway; it replaces both https://fal.run and https://queue.fal.run.',
    helpUrl: 'https://fal.ai/docs/documentation/model-apis/inference/queue',
    required: false,
    example: 'https://fal.run',
  },
]

registerSecrets(aiImageGenerationFalSecretDefinitions)
