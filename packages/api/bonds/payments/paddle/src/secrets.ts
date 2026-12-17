/**
 * Paddle payments secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Content is derived MECHANICALLY from this package's mlcl registry
 * secrets entry (label/instructions/setupUrl/example) via the fleet
 * formula, so packages sharing a key register byte-identical definitions
 * and registration order never matters.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/**
 * Secret definitions required by the Paddle payments bond.
 *
 * Sandbox and live are separate Paddle accounts: each has its own API key and
 * its own webhook secret, and neither works against the other's API host.
 */
export const paymentsPaddleSecretDefinitions: SecretDefinition[] = [
  {
    key: 'PADDLE_API_KEY',
    description:
      'Paddle API key — Paddle dashboard → My account → Settings → Authentication → create an API key with the subscription (read and write), transaction (read and write) and customer portal session (write) permissions; this is the server-only key, NOT the client-side token Paddle.js uses. Sandbox keys (pdl_sdbx_…) come from sandbox-vendors.paddle.com.',
    helpUrl: 'https://vendors.paddle.com/',
    required: true,
    example: 'pdl_live_apikey_...',
  },
  {
    key: 'PADDLE_WEBHOOK_SECRET',
    description:
      'Paddle webhook secret key — Paddle dashboard → Events → Notifications → New destination (type: webhook) pointing at {apiUrl}/api/users/payment-notification/paddle with the subscription events selected; then Edit destination and copy its secret key.',
    helpUrl: 'https://vendors.paddle.com/',
    required: true,
    example: 'pdl_ntfset_...',
  },
  {
    key: 'PADDLE_ENVIRONMENT',
    description:
      'Paddle environment — Optional. `sandbox` calls sandbox-api.paddle.com, `production` (or `live`) calls api.paddle.com. When unset it follows the API key (pdl_sdbx_… keys use the sandbox) and otherwise defaults to production.',
    helpUrl: 'https://developer.paddle.com/api-reference/about/authentication',
    required: false,
    example: 'sandbox',
  },
  {
    key: 'PADDLE_BASE_URL',
    description:
      'Paddle API base URL — Optional. Overrides the API host (a broker, a compatible endpoint, or a test double); when set, PADDLE_ENVIRONMENT is ignored.',
    helpUrl: 'https://developer.paddle.com/api-reference/overview',
    required: false,
    example: 'https://sandbox-api.paddle.com',
  },
]

registerSecrets(paymentsPaddleSecretDefinitions)
