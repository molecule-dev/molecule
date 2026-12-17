/**
 * Intercom secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Intercom support bond. */
export const supportIntercomSecretDefinitions: SecretDefinition[] = [
  {
    key: 'INTERCOM_ACCESS_TOKEN',
    description:
      'Intercom access token — Intercom → Settings → Integrations → Developer Hub → your app → Configure → Authentication → Access token. The app needs the read/write users and companies, read/write conversations, and read admins permissions. Server-side only: never send it to the browser.',
    helpUrl: 'https://developers.intercom.com/docs/build-an-integration/learn-more/authentication',
    required: true,
    example: '<intercom-access-token>',
  },
  {
    key: 'INTERCOM_CLIENT_SECRET',
    description:
      'Intercom app client secret — Optional. Only needed to verify webhook signatures with verifyWebhookSignature(); Developer Hub → your app → Configure → Basic information → Client secret. Server-side only.',
    helpUrl:
      'https://developers.intercom.com/docs/references/webhooks/webhook-models#signed-notifications',
    required: false,
    example: '00000000-0000-0000-0000-000000000000',
  },
  {
    key: 'INTERCOM_IDENTITY_SECRET',
    description:
      'Intercom Messenger identity verification secret — Optional. Only needed for createIdentityVerificationHash(); Intercom → Settings → Channels → Messenger → Security → Identity verification secret for web. Server-side only: the browser receives the hash, never this secret.',
    helpUrl:
      'https://www.intercom.com/help/en/articles/183-set-up-identity-verification-for-web-and-mobile',
    required: false,
    example: '0000000000000000000000000000000000000000',
  },
  {
    key: 'INTERCOM_BASE_URL',
    description:
      'Intercom API base URL — Optional. Replaces https://api.intercom.io (https://api.eu.intercom.io or https://api.au.intercom.io for EU / AU-hosted workspaces, an egress proxy, or a test double).',
    helpUrl:
      'https://developers.intercom.com/docs/build-an-integration/learn-more/rest-apis/regional-hosting',
    required: false,
    example: 'https://api.intercom.io',
  },
]

registerSecrets(supportIntercomSecretDefinitions)
