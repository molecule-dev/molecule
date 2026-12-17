/**
 * Calendly scheduling secret definitions — self-registered at import time so
 * the runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Calendly scheduling bond. */
export const schedulingCalendlySecretDefinitions: SecretDefinition[] = [
  {
    key: 'CALENDLY_ACCESS_TOKEN',
    description:
      'Calendly personal access token (or an OAuth access token) — Calendly → Profile menu → Developer → Personal access tokens → Create, with the scopes users:read, event_types:read, scheduled_events:read, scheduled_events:write and scheduling_links:write. It acts as the user that owns the event types. Server-side only: never send it to the browser.',
    helpUrl:
      'https://developer.calendly.com/docs/authentication/how-to-authenticate-with-personal-access-tokens',
    required: true,
    example: 'eyJraWQiOiJleGFtcGxlIiwidHlwIjoiUEFUIiwiYWxnIjoiRVMyNTYifQ.example.signature',
  },
  {
    key: 'CALENDLY_USER_URI',
    description:
      'Calendly user URI — Optional. The user whose event types listEventTypes() lists (an organization admin token can name another member). Leave it unset to use the token owner, looked up once with GET /users/me.',
    helpUrl: 'https://developer.calendly.com/api-docs/calendly-api/users/get-current-user',
    required: false,
    example: 'https://api.calendly.com/users/AAAAAAAAAAAAAAAA',
  },
  {
    key: 'CALENDLY_WEBHOOK_SIGNING_KEY',
    description:
      "Calendly webhook signing key — Optional. Only needed to verify webhook requests with verifyWebhookSignature(). For a personal access token, set the same value as signing_key when you create the webhook subscription (without one Calendly sends no signature); for an OAuth app, use the app's webhook signing key. Server-side only.",
    helpUrl: 'https://developer.calendly.com/docs/webhooks/overview',
    required: false,
    example: 'a-long-random-string-you-chose',
  },
  {
    key: 'CALENDLY_BASE_URL',
    description:
      'Calendly API base URL — Optional. Replaces https://api.calendly.com (an egress proxy or a test double); /event_types, /scheduled_events and the other endpoint paths are appended.',
    helpUrl: 'https://developer.calendly.com/api-docs/overview/api/reference',
    required: false,
    example: 'https://api.calendly.com',
  },
]

registerSecrets(schedulingCalendlySecretDefinitions)
