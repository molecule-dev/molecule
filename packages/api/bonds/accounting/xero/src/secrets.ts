/**
 * Xero secret definitions — self-registered at import time so the runtime
 * secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Xero accounting bond. */
export const accountingXeroSecretDefinitions: SecretDefinition[] = [
  {
    key: 'XERO_ACCESS_TOKEN',
    description:
      'Xero OAuth 2.0 access token for your app (developer.xero.com → My Apps), with the accounting.contacts, accounting.transactions and accounting.settings.read scopes. It EXPIRES 30 minutes after it is issued: whatever refreshes it must keep this value current (it is read on every call), or pass createProvider({ accessToken: () => currentToken }) instead. Server-side only: never send it to the browser.',
    helpUrl: 'https://developer.xero.com/documentation/guides/oauth2/auth-flow',
    required: true,
    example: 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJ…',
  },
  {
    key: 'XERO_TENANT_ID',
    description:
      'The Xero organisation (tenant) to work in — the tenantId GUID that GET https://api.xero.com/connections returns for your access token, not the organisation name or short code.',
    helpUrl: 'https://developer.xero.com/documentation/guides/oauth2/tenants',
    required: true,
    pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
    example: '00000000-0000-0000-0000-000000000000',
  },
  {
    key: 'XERO_WEBHOOK_KEY',
    description:
      'Xero webhook signing key — Optional. Only needed to verify webhook deliveries with verifyWebhookSignature(); shown under My Apps → your app → Webhooks. Server-side only.',
    helpUrl: 'https://developer.xero.com/documentation/guides/webhooks/overview',
    required: false,
    example: 'base64-webhook-key-from-the-xero-developer-portal',
  },
  {
    key: 'XERO_BASE_URL',
    description:
      'Xero Accounting API base URL — Optional. Replaces https://api.xero.com/api.xro/2.0 (an egress proxy or a test double); paths such as /Invoices are appended.',
    helpUrl: 'https://developer.xero.com/documentation/api/accounting/overview',
    required: false,
    example: 'https://api.xero.com/api.xro/2.0',
  },
]

registerSecrets(accountingXeroSecretDefinitions)
