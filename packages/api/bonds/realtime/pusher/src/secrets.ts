/**
 * Pusher Channels secret definitions — self-registered at import time so the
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

/** Secret definitions required by the Pusher Channels realtime bond. */
export const realtimePusherSecretDefinitions: SecretDefinition[] = [
  {
    key: 'PUSHER_APP_ID',
    description: 'Pusher app ID — Pusher dashboard → Channels → your app → App Keys → copy app_id.',
    helpUrl: 'https://dashboard.pusher.com/',
    required: true,
    example: '1234567',
  },
  {
    key: 'PUSHER_KEY',
    description:
      'Pusher app key — Pusher dashboard → Channels → your app → App Keys → copy key. It is public: the browser client connects with the same key.',
    helpUrl: 'https://dashboard.pusher.com/',
    required: true,
    example: 'xxxxxxxxxxxxxxxxxxxx',
  },
  {
    key: 'PUSHER_SECRET',
    description:
      'Pusher app secret — Pusher dashboard → Channels → your app → App Keys → copy secret. Server-only: never send it to the browser.',
    helpUrl: 'https://dashboard.pusher.com/',
    required: true,
    example: 'xxxxxxxxxxxxxxxxxxxx',
  },
  {
    key: 'PUSHER_CLUSTER',
    description:
      'Pusher cluster — Optional. The cluster shown beside the app keys (e.g. mt1, eu, ap2); the default is mt1.',
    helpUrl: 'https://pusher.com/docs/channels/miscellaneous/clusters/',
    required: false,
    example: 'eu',
    default: 'mt1',
  },
  {
    key: 'PUSHER_BASE_URL',
    description:
      'Pusher API base URL — Optional. Only set for a credential broker or a Pusher-compatible server (Soketi, Laravel Reverb); it replaces the URL built from PUSHER_CLUSTER.',
    helpUrl: 'https://pusher.com/docs/channels/library_auth_reference/rest-api/',
    required: false,
    example: 'https://api-mt1.pusher.com',
  },
]

registerSecrets(realtimePusherSecretDefinitions)
