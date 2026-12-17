/**
 * Amplitude secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Content follows the fleet formula (`<Label> — <instructions>`), so
 * packages sharing a key register byte-identical definitions and
 * registration order never matters.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Amplitude analytics bond. */
export const analyticsAmplitudeSecretDefinitions: SecretDefinition[] = [
  {
    key: 'AMPLITUDE_API_KEY',
    description:
      'Amplitude API key — Copy the API Key from Amplitude → Settings → Organization settings → Projects → (your project). The Secret Key is not needed.',
    helpUrl: 'https://amplitude.com/docs/apis/authentication',
    required: true,
    example: '0123456789abcdef0123456789abcdef',
  },
  {
    key: 'AMPLITUDE_BASE_URL',
    description:
      'Amplitude API base URL — Optional. Set https://api.eu.amplitude.com for a project in the EU data center, or the origin of your proxy.',
    helpUrl: 'https://amplitude.com/docs/apis/analytics/http-v2',
    required: false,
    example: 'https://api.eu.amplitude.com',
    default: 'https://api2.amplitude.com',
  },
]

registerSecrets(analyticsAmplitudeSecretDefinitions)
