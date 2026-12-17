/**
 * Clerk secret definitions — self-registered at import time so the runtime
 * secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Only `CLERK_PUBLISHABLE_KEY` is required: it is public and is all session
 * verification needs. `CLERK_SECRET_KEY` adds the Backend API (user lookup and
 * management); the two URLs are overrides.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions of the Clerk external-auth bond. */
export const externalAuthClerkSecretDefinitions: SecretDefinition[] = [
  {
    key: 'CLERK_PUBLISHABLE_KEY',
    description:
      'Clerk publishable key — Clerk Dashboard → API keys → copy the Publishable key (pk_test_... or pk_live_...). It is public (the app frontend already ships it) and is all session verification needs.',
    helpUrl: 'https://dashboard.clerk.com/~/api-keys',
    required: true,
    example: 'pk_test_...',
  },
  {
    key: 'CLERK_SECRET_KEY',
    description:
      'Clerk secret key — Optional. Clerk Dashboard → API keys → copy the Secret key (sk_test_... or sk_live_...). Enables user lookup (email) and user management through the Clerk Backend API. Server-only: never expose it to the browser.',
    helpUrl: 'https://dashboard.clerk.com/~/api-keys',
    required: false,
    example: 'sk_test_...',
  },
  {
    key: 'CLERK_JWKS_URL',
    description:
      'Clerk JWKS URL — Optional. Your Frontend API URL followed by /.well-known/jwks.json. Set it to verify tokens without a publishable key, or to fetch the signing keys from somewhere other than the Frontend API the publishable key names (a proxy).',
    helpUrl: 'https://dashboard.clerk.com/~/api-keys',
    required: false,
    example: 'https://clerk.example.com/.well-known/jwks.json',
  },
  {
    key: 'CLERK_BASE_URL',
    description:
      'Clerk Backend API base URL — Optional. Override for a proxy or credential broker; defaults to https://api.clerk.com/v1.',
    helpUrl: 'https://clerk.com/docs/reference/backend-api',
    required: false,
    example: 'https://api.clerk.com/v1',
  },
]

registerSecrets(externalAuthClerkSecretDefinitions)
