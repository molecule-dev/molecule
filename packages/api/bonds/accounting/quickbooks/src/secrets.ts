/**
 * QuickBooks Online secret definitions — self-registered at import time so
 * the runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the QuickBooks Online accounting bond. */
export const accountingQuickBooksSecretDefinitions: SecretDefinition[] = [
  {
    key: 'QUICKBOOKS_ACCESS_TOKEN',
    description:
      'QuickBooks Online OAuth 2.0 access token for your Intuit app (developer.intuit.com → your app → Keys & credentials), granted the com.intuit.quickbooks.accounting scope. It EXPIRES one hour after it is issued: whatever refreshes it must keep this value current (it is read on every call), or pass createProvider({ accessToken: () => currentToken }) instead. Server-side only: never send it to the browser.',
    helpUrl:
      'https://developer.intuit.com/app/developer/qbo/docs/develop/authentication-and-authorization/oauth-2.0',
    required: true,
    example: 'eyJlbmMiOiJBMTI4Q0JDLUhTMjU2IiwiYWxnIjoiZGlyIn0..…',
  },
  {
    key: 'QUICKBOOKS_REALM_ID',
    description:
      'The QuickBooks company (realm) to work in — the numeric realmId Intuit returns with the authorization code when the company connects your app (also shown under Settings → Account and settings → Billing & subscription as "Company ID"), not the company name.',
    helpUrl:
      'https://developer.intuit.com/app/developer/qbo/docs/develop/authentication-and-authorization/oauth-2.0',
    required: true,
    pattern: '^\\d{1,32}$',
    example: '9341453050298765',
  },
  {
    key: 'QUICKBOOKS_VERIFIER_TOKEN',
    description:
      'QuickBooks webhook verifier token — Optional. Only needed to verify webhook deliveries with verifyWebhookSignature(); shown under developer.intuit.com → your app → Webhooks. Server-side only.',
    helpUrl: 'https://developer.intuit.com/app/developer/qbo/docs/develop/webhooks',
    required: false,
    example: 'a1b2c3d4-e5f6-7a8b-9c0d-e1f2a3b4c5d6',
  },
  {
    key: 'QUICKBOOKS_SANDBOX',
    description:
      'Use the QuickBooks sandbox API — Optional. Set to true for a sandbox company (https://sandbox-quickbooks.api.intuit.com); false or unset uses production (https://quickbooks.api.intuit.com). Any other value is refused.',
    helpUrl: 'https://developer.intuit.com/app/developer/qbo/docs/develop/sandboxes',
    required: false,
    pattern: '^(true|false|1|0|yes|no)$',
    example: 'true',
  },
  {
    key: 'QUICKBOOKS_BASE_URL',
    description:
      'QuickBooks Online API base URL — Optional. Replaces https://quickbooks.api.intuit.com/v3 (an egress proxy or a test double) and takes precedence over QUICKBOOKS_SANDBOX; paths such as /company/{realmId}/invoice are appended.',
    helpUrl:
      'https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/invoice',
    required: false,
    example: 'https://quickbooks.api.intuit.com/v3',
  },
]

registerSecrets(accountingQuickBooksSecretDefinitions)
