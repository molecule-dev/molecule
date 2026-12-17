/**
 * Polar payments secret definitions — self-registered at import time so the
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

/**
 * Secret definitions required by the Polar payments bond.
 *
 * `POLAR_ACCESS_TOKEN` and `POLAR_WEBHOOK_SECRET` are both required: the token
 * creates and verifies purchases, and the webhook is the only way renewals,
 * cancellations and revocations reach the app after the first purchase. The
 * other three only point the bond at a different environment, host or API
 * version.
 */
export const paymentsPolarSecretDefinitions: SecretDefinition[] = [
  {
    key: 'POLAR_ACCESS_TOKEN',
    description:
      'Polar organization access token — Polar dashboard → Settings → Access Tokens → Create token, with the scopes checkouts:read, checkouts:write, subscriptions:read, subscriptions:write, orders:read, products:read and customer_sessions:write. A token belongs to ONE environment: create it in the sandbox dashboard when POLAR_ENVIRONMENT=sandbox.',
    helpUrl: 'https://polar.sh/to/dashboard/settings/access-tokens',
    required: true,
    example: 'polar_oat_...',
  },
  {
    key: 'POLAR_WEBHOOK_SECRET',
    description:
      'Polar webhook secret — Polar dashboard → Settings → Webhooks → Add Endpoint → set the URL to {apiUrl}/api/users/payment-notification/polar, choose the Raw format, select every subscription.* event plus order.refunded, then copy the secret Polar generates for the endpoint.',
    helpUrl: 'https://polar.sh/to/dashboard/settings/webhooks',
    required: true,
    example: 'whsec_...',
  },
  {
    key: 'POLAR_ENVIRONMENT',
    description:
      'Polar environment — Optional. "production" (the default) or "sandbox". The sandbox is a separate Polar account with its own access token, products and webhook secret, and no real money moves there.',
    helpUrl: 'https://polar.sh/docs/integrate/sandbox',
    required: false,
    example: 'sandbox',
    default: 'production',
  },
  {
    key: 'POLAR_BASE_URL',
    description:
      'Polar API base URL — Optional. Overrides the base URL chosen by POLAR_ENVIRONMENT (a broker, a compatible endpoint, or a test double). It must include the /v1 path segment.',
    helpUrl: 'https://polar.sh/docs/api-reference/current/introduction',
    required: false,
    example: 'https://sandbox-api.polar.sh/v1',
  },
  {
    key: 'POLAR_API_VERSION',
    description:
      'Polar API version — Optional. The dated API version sent as the Polar-Version header. Leave it unset to use the version this package was written against; set it only when Polar has retired that version and you cannot upgrade the package yet.',
    helpUrl: 'https://polar.sh/docs/api-reference/current/versioning',
    required: false,
    example: '2026-10',
    default: '2026-10',
  },
]

registerSecrets(paymentsPolarSecretDefinitions)
