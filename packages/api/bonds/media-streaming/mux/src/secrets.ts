/**
 * Mux secret definitions — self-registered at import time so the runtime
 * secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Mux media streaming bond. */
export const mediaStreamingMuxSecretDefinitions: SecretDefinition[] = [
  {
    key: 'MUX_TOKEN_ID',
    description:
      'Mux access token ID — Mux Dashboard → Settings → Access Tokens → Generate new token (Mux Video: Read + Write), for the environment you deploy to.',
    helpUrl: 'https://dashboard.mux.com/settings/access-tokens',
    required: true,
    example: '44c819de-4add-4c9f-b2e9-384a0a71bede',
  },
  {
    key: 'MUX_TOKEN_SECRET',
    description:
      'Mux access token secret — shown once, next to the token ID, when the access token is generated.',
    helpUrl: 'https://dashboard.mux.com/settings/access-tokens',
    required: true,
    example: 'xxxx....',
  },
  {
    key: 'MUX_WEBHOOK_SECRET',
    description:
      'Mux webhook signing secret — Optional. Mux Dashboard → Settings → Webhooks → your endpoint → Show Signing Secret; needed only to verify incoming Mux webhooks.',
    helpUrl: 'https://dashboard.mux.com/settings/webhooks',
    required: false,
    example: 'xxxx....',
  },
  {
    key: 'MUX_BASE_URL',
    description:
      'Mux API base URL — Optional. Overrides https://api.mux.com/video/v1 (for a proxy or local mock); must be https unless the host is loopback.',
    helpUrl: 'https://www.mux.com/docs/api-reference',
    required: false,
    example: 'https://api.mux.com/video/v1',
  },
]

registerSecrets(mediaStreamingMuxSecretDefinitions)
