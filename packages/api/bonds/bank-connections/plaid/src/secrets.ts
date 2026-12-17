/**
 * Plaid secret definitions — self-registered at import time so the runtime
 * secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Plaid bank-connections bond. */
export const bankConnectionsPlaidSecretDefinitions: SecretDefinition[] = [
  {
    key: 'PLAID_CLIENT_ID',
    description:
      'Plaid client ID — Plaid Dashboard → Developers → Keys → client_id. The same ID is used in every Plaid environment.',
    helpUrl: 'https://dashboard.plaid.com/developers/keys',
    required: true,
    example: '5f2b1c9e....',
  },
  {
    key: 'PLAID_SECRET',
    description:
      'Plaid secret for the environment in PLAID_ENV — Plaid Dashboard → Developers → Keys (sandbox and production have different secrets). Server-side only: never send it to the browser or log it.',
    helpUrl: 'https://dashboard.plaid.com/developers/keys',
    required: true,
    example: 'b3c1a2d4....',
  },
  {
    key: 'PLAID_ENV',
    description:
      "Plaid environment — Optional. 'sandbox' (default, test institutions and fake data) or 'production' (real banks). Must match the PLAID_SECRET you set.",
    helpUrl: 'https://plaid.com/docs/sandbox/',
    required: false,
    example: 'sandbox',
  },
  {
    key: 'PLAID_BASE_URL',
    description:
      'Plaid API base URL — Optional. Replaces the PLAID_ENV host (an egress proxy or a test double). Must be https unless it points at localhost.',
    helpUrl: 'https://plaid.com/docs/api/',
    required: false,
    example: 'https://sandbox.plaid.com',
  },
]

registerSecrets(bankConnectionsPlaidSecretDefinitions)
