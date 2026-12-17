/**
 * Cloudinary secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Content follows the fleet formula (`<Label> — <instructions>`, setup URL,
 * example), so packages sharing a key register byte-identical definitions and
 * registration order never matters.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions required by the Cloudinary image bond. */
export const imageCloudinarySecretDefinitions: SecretDefinition[] = [
  {
    key: 'CLOUDINARY_CLOUD_NAME',
    description:
      'Cloudinary cloud name — Cloudinary Console → Settings → API Keys; the cloud name is shown at the top of the page.',
    helpUrl: 'https://console.cloudinary.com/settings/api-keys',
    required: true,
    example: 'my-cloud',
  },
  {
    key: 'CLOUDINARY_API_KEY',
    description:
      'Cloudinary API key — Cloudinary Console → Settings → API Keys → copy the API Key of a key pair.',
    helpUrl: 'https://console.cloudinary.com/settings/api-keys',
    required: true,
    example: '123456789012345',
  },
  {
    key: 'CLOUDINARY_API_SECRET',
    description:
      'Cloudinary API secret — Cloudinary Console → Settings → API Keys → reveal the API Secret of the same key pair. It signs every request, so keep it server-side.',
    helpUrl: 'https://console.cloudinary.com/settings/api-keys',
    required: true,
    example: 'a1B2c3D4e5F6g7H8i9J0k1L2m3N',
  },
  {
    key: 'CLOUDINARY_BASE_URL',
    description:
      'Cloudinary API base URL — Optional. Replaces https://api.cloudinary.com for upload and destroy calls (a regional API host or a test server).',
    helpUrl: 'https://cloudinary.com/documentation/image_upload_api_reference',
    required: false,
    example: 'https://api.cloudinary.com',
  },
]

registerSecrets(imageCloudinarySecretDefinitions)
