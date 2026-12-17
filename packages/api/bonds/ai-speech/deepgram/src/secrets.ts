/**
 * Deepgram speech secret definitions — self-registered at import time so the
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

/** Secret definitions used by the Deepgram speech bond. */
export const aiSpeechDeepgramSecretDefinitions: SecretDefinition[] = [
  {
    key: 'DEEPGRAM_API_KEY',
    description:
      'Deepgram API key — Deepgram Console → your project → Settings → API Keys → Create a New API Key (the Member role is enough).',
    helpUrl: 'https://console.deepgram.com/',
    required: true,
    example: '3f2a9c...',
  },
  {
    key: 'DEEPGRAM_BASE_URL',
    description:
      'Deepgram API base URL — Optional. Replaces https://api.deepgram.com/v1, version path included: https://api.eu.deepgram.com/v1 for EU data residency, or your self-hosted Deepgram URL.',
    helpUrl: 'https://developers.deepgram.com/reference/custom-endpoints',
    required: false,
    example: 'https://api.eu.deepgram.com/v1',
  },
]

registerSecrets(aiSpeechDeepgramSecretDefinitions)
