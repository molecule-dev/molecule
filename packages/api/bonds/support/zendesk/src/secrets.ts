/**
 * Zendesk secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Zendesk support bond. */
export const supportZendeskSecretDefinitions: SecretDefinition[] = [
  {
    key: 'ZENDESK_SUBDOMAIN',
    description:
      'Zendesk subdomain — ONLY the first label of your Zendesk address: "acme" for https://acme.zendesk.com (not the full host or URL).',
    helpUrl: 'https://developer.zendesk.com/api-reference/introduction/requests/',
    required: true,
    pattern: '^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$',
    example: 'acme',
  },
  {
    key: 'ZENDESK_EMAIL',
    description:
      'Email address of the Zendesk agent or admin the API token belongs to — replies, notes and closes without an explicit author are recorded as this person. Not needed when ZENDESK_ACCESS_TOKEN is set.',
    helpUrl: 'https://developer.zendesk.com/api-reference/introduction/security-and-auth/',
    required: true,
    example: 'support-bot@acme.com',
  },
  {
    key: 'ZENDESK_API_TOKEN',
    description:
      'Zendesk API token — Admin Center → Apps and integrations → APIs → API tokens → Add API token (token access must be enabled). Server-side only: never send it to the browser. Not needed when ZENDESK_ACCESS_TOKEN is set.',
    helpUrl:
      'https://support.zendesk.com/hc/en-us/articles/4408889192858-Managing-API-token-access-to-the-Zendesk-API',
    required: true,
    example: 'Abc123dEf456GhI789jKl012MnO345pQr678StU9',
  },
  {
    key: 'ZENDESK_ACCESS_TOKEN',
    description:
      'Zendesk OAuth access token — Optional. Used instead of ZENDESK_EMAIL + ZENDESK_API_TOKEN when set; needs the read and write scopes (or users:read users:write tickets:read tickets:write). Server-side only.',
    helpUrl:
      'https://developer.zendesk.com/documentation/authentication/creating-and-using-oauth-tokens-with-the-api/',
    required: false,
    example: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  },
  {
    key: 'ZENDESK_WEBHOOK_SECRET',
    description:
      'Zendesk webhook signing secret — Optional. Only needed to verify webhook signatures with verifyWebhookSignature(); Admin Center → Apps and integrations → Webhooks → your webhook → Signing secret → Reveal secret. Server-side only.',
    helpUrl: 'https://developer.zendesk.com/documentation/webhooks/verifying/',
    required: false,
    example: 'dGhpc19zZWNyZXRfaXNfZm9yX3Rlc3Rpbmdfb25seQ==',
  },
  {
    key: 'ZENDESK_BASE_URL',
    description:
      'Zendesk API base URL — Optional. Replaces https://<ZENDESK_SUBDOMAIN>.zendesk.com/api/v2 (a host-mapped domain, an egress proxy, or a test double). Include the /api/v2 path.',
    helpUrl: 'https://developer.zendesk.com/api-reference/introduction/requests/',
    required: false,
    example: 'https://acme.zendesk.com/api/v2',
  },
]

registerSecrets(supportZendeskSecretDefinitions)
