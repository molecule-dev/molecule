/**
 * HubSpot CRM secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the HubSpot CRM bond. */
export const crmHubspotSecretDefinitions: SecretDefinition[] = [
  {
    key: 'HUBSPOT_ACCESS_TOKEN',
    description:
      'HubSpot private app access token — HubSpot → Settings → Integrations → Private Apps → your app → Auth → Access token. Grant the crm.objects.contacts.read/.write and crm.objects.deals.read/.write scopes, plus crm.objects.companies.read/.write when deals link companies. Server-side only: never send it to the browser.',
    helpUrl: 'https://developers.hubspot.com/docs/api/private-apps',
    required: true,
    example: 'pat-na1-...',
  },
  {
    key: 'HUBSPOT_CLIENT_SECRET',
    description:
      'HubSpot app client secret — Optional. Only needed to verify webhook signatures with verifyWebhookSignature(); shown on the same Auth tab as the access token. Server-side only.',
    helpUrl: 'https://developers.hubspot.com/docs/api/webhooks/validating-requests',
    required: false,
    example: '00000000-0000-0000-0000-000000000000',
  },
  {
    key: 'HUBSPOT_BASE_URL',
    description:
      'HubSpot API base URL — Optional. Replaces https://api.hubapi.com (an egress proxy or a test double); /crm/v3/… paths are appended.',
    helpUrl: 'https://developers.hubspot.com/docs/api/overview',
    required: false,
    example: 'https://api.hubapi.com',
  },
]

registerSecrets(crmHubspotSecretDefinitions)
