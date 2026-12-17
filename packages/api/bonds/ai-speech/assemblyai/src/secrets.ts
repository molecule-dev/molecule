/**
 * AssemblyAI speech secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Content follows the fleet formula (`description` is `<Label> — <instructions>`,
 * plus `helpUrl` and `example`), so packages sharing a key register
 * byte-identical definitions and registration order never matters.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the AssemblyAI speech bond. */
export const aiSpeechAssemblyaiSecretDefinitions: SecretDefinition[] = [
  {
    key: 'ASSEMBLYAI_API_KEY',
    description:
      'AssemblyAI API key — Copy a key from the AssemblyAI dashboard (API Keys page). Keep it on the server.',
    helpUrl: 'https://www.assemblyai.com/dashboard/api-keys',
    required: true,
    example: '0123456789abcdef0123456789abcdef',
  },
  {
    key: 'ASSEMBLYAI_BASE_URL',
    description:
      'AssemblyAI API base URL — Optional. Set https://api.eu.assemblyai.com/v2 to process audio in the EU; defaults to https://api.assemblyai.com/v2.',
    helpUrl: 'https://www.assemblyai.com/docs/pre-recorded-audio/select-the-region',
    required: false,
    example: 'https://api.eu.assemblyai.com/v2',
  },
]

registerSecrets(aiSpeechAssemblyaiSecretDefinitions)
