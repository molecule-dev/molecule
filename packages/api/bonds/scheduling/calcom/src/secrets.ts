/**
 * Cal.com scheduling secret definitions — self-registered at import time so
 * the runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Cal.com scheduling bond. */
export const schedulingCalcomSecretDefinitions: SecretDefinition[] = [
  {
    key: 'CALCOM_API_KEY',
    description:
      'Cal.com API key — Cal.com → Settings → Developer → API Keys → Create (keys start with cal_). It acts as the account that owns the event types and bookings. Server-side only: never send it to the browser.',
    helpUrl: 'https://cal.com/docs/api-reference/v2/introduction',
    required: true,
    example: 'cal_live_...',
  },
  {
    key: 'CALCOM_WEBHOOK_SECRET',
    description:
      'Cal.com webhook secret — Optional. Only needed to verify webhook requests with verifyWebhookSignature(); set the same value as the secret of the webhook in Cal.com → Settings → Developer → Webhooks. Server-side only.',
    helpUrl: 'https://cal.com/help/webhooks',
    required: false,
    example: 'a-long-random-string-you-chose',
  },
  {
    key: 'CALCOM_BASE_URL',
    description:
      'Cal.com API v2 base URL — Optional. Replaces https://api.cal.com/v2 (a self-hosted Cal.com, an egress proxy or a test double) and must include the /v2 path; /bookings, /slots and /event-types are appended.',
    helpUrl: 'https://cal.com/docs/api-reference/v2/introduction',
    required: false,
    example: 'https://api.cal.com/v2',
  },
]

registerSecrets(schedulingCalcomSecretDefinitions)
