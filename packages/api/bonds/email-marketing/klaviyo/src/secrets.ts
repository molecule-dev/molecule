/**
 * Klaviyo email-marketing secret definitions — self-registered at import
 * time so the runtime secrets registry (`@molecule/api-secrets`) can drive
 * boot-time configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Klaviyo email-marketing bond. */
export const emailMarketingKlaviyoSecretDefinitions: SecretDefinition[] = [
  {
    key: 'KLAVIYO_API_KEY',
    description:
      'Klaviyo private API key (starts with "pk_") — Klaviyo → Settings → API keys → Create Private API Key, with Full Access or write access to Profiles, Subscriptions, Lists, Events and Data Privacy. The 6-character public key (site ID) does not work here. Server-side only: never send it to the browser.',
    helpUrl: 'https://developers.klaviyo.com/en/reference/api_overview',
    required: true,
    pattern: '^pk_[A-Za-z0-9]+$',
    example: 'pk_yourprivatekey',
  },
  {
    key: 'KLAVIYO_LIST_ID',
    description:
      'Klaviyo list that upsertContact() subscribes new contacts to when a call passes no listId — Klaviyo → Lists & segments → the list → Settings → List ID. Optional: without it contacts get email consent but join no list.',
    helpUrl: 'https://developers.klaviyo.com/en/reference/get_lists',
    required: false,
    example: 'Y6nRLr',
  },
  {
    key: 'KLAVIYO_BASE_URL',
    description:
      'Klaviyo API root — Optional. Replaces https://a.klaviyo.com/api (an egress proxy or a test double); /profiles, /events and the other paths are appended, so include the /api path.',
    helpUrl: 'https://developers.klaviyo.com/en/reference/api_overview',
    required: false,
    example: 'https://a.klaviyo.com/api',
  },
]

registerSecrets(emailMarketingKlaviyoSecretDefinitions)
