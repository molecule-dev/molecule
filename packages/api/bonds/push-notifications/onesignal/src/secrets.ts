/**
 * OneSignal push notification secret definitions — self-registered at import time so
 * the runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions for the OneSignal push notifications bond. */
export const pushNotificationsOnesignalSecretDefinitions: SecretDefinition[] = [
  {
    key: 'ONESIGNAL_APP_ID',
    description:
      'OneSignal App ID — OneSignal dashboard → Settings → Keys & IDs → App ID (a UUID; it is public, the client SDK is initialized with the same value).',
    helpUrl: 'https://documentation.onesignal.com/docs/en/keys-and-ids',
    required: true,
    example: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
  },
  {
    key: 'ONESIGNAL_API_KEY',
    description:
      'OneSignal App API key — OneSignal dashboard → Settings → Keys & IDs → Add Key. The value starts with os_v2_app_ and is shown only once; use the App API key, not the Organization API key.',
    helpUrl: 'https://documentation.onesignal.com/docs/en/keys-and-ids',
    required: true,
    example: 'os_v2_app_...',
  },
  {
    key: 'ONESIGNAL_BASE_URL',
    description:
      'OneSignal API base URL — Optional. Override the REST API base URL (a proxy or a test server); defaults to https://api.onesignal.com.',
    helpUrl: 'https://documentation.onesignal.com/reference/rest-api-overview',
    required: false,
    example: 'https://api.onesignal.com',
  },
]

registerSecrets(pushNotificationsOnesignalSecretDefinitions)
