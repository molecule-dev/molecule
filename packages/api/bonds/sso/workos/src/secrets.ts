/**
 * WorkOS SSO secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the WorkOS SSO bond. */
export const ssoWorkOSSecretDefinitions: SecretDefinition[] = [
  {
    key: 'WORKOS_API_KEY',
    description:
      'WorkOS secret API key (starts with sk_) — WorkOS dashboard → API Keys, in the Staging or Production environment you deploy against. Authenticates the code exchange and connection reads. Server-side only: never send it to the browser.',
    helpUrl: 'https://dashboard.workos.com/api-keys',
    required: true,
    pattern: '^sk_',
    example: 'sk_...',
  },
  {
    key: 'WORKOS_CLIENT_ID',
    description:
      'WorkOS client ID (starts with client_) — WorkOS dashboard → API Keys → Client ID, from the same environment as WORKOS_API_KEY. Public: it appears in the sign-in redirect URL.',
    helpUrl: 'https://dashboard.workos.com/api-keys',
    required: true,
    pattern: '^client_',
    example: 'client_...',
  },
  {
    key: 'WORKOS_WEBHOOK_SECRET',
    description:
      'WorkOS webhook signing secret — Optional. WorkOS dashboard → Webhooks → your endpoint → Signing secret; needed only to verify incoming webhooks with verifyWebhookSignature().',
    helpUrl: 'https://workos.com/docs/events/data-syncing/webhooks',
    required: false,
    example: 'whsec_...',
  },
  {
    key: 'WORKOS_BASE_URL',
    description:
      'WorkOS API base URL — Optional. Replaces https://api.workos.com (an egress proxy or a test double); /sso/authorize, /sso/token and /connections are appended.',
    helpUrl: 'https://workos.com/docs/reference',
    required: false,
    example: 'https://api.workos.com',
  },
]

registerSecrets(ssoWorkOSSecretDefinitions)
