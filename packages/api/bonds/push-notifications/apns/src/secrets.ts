/**
 * APNs push notification secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can report configuration
 * guidance and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions for the Apple Push Notification service (APNs HTTP/2) push bond. */
export const pushNotificationsApnsSecretDefinitions: SecretDefinition[] = [
  {
    key: 'APNS_KEY_ID',
    description:
      'APNs auth key ID — Apple Developer → Certificates, Identifiers & Profiles → Keys → create a key with Apple Push Notifications service (APNs) enabled; the 10-character Key ID shown next to it.',
    helpUrl: 'https://developer.apple.com/account/resources/authkeys/list',
    required: true,
    example: 'ABC123DEFG',
  },
  {
    key: 'APNS_TEAM_ID',
    description:
      'Apple Developer Team ID — Apple Developer → Account → Membership details → Team ID (10 characters).',
    helpUrl: 'https://developer.apple.com/account',
    required: true,
    example: 'DEF123GHIJ',
  },
  {
    key: 'APNS_PRIVATE_KEY',
    description:
      'APNs auth key (.p8) — Contents of the AuthKey_<KeyID>.p8 file downloaded once when the APNs key was created: the PEM text (literal \\n escapes are supported) or the whole file base64-encoded.',
    helpUrl: 'https://developer.apple.com/account/resources/authkeys/list',
    required: true,
    example: '<p8-pkcs8-pem-private-key-with-escaped-newlines>',
  },
  {
    key: 'APNS_BUNDLE_ID',
    description:
      'iOS app bundle ID — The bundle identifier of the iOS app that registered the device tokens (Xcode → target → Signing & Capabilities); sent as the apns-topic header.',
    helpUrl: 'https://developer.apple.com/account/resources/identifiers/list',
    required: true,
    example: 'com.example.app',
  },
  {
    key: 'APNS_SANDBOX',
    description:
      'APNs sandbox — Optional. Set to true to deliver through api.sandbox.push.apple.com, which only accepts device tokens from development builds run from Xcode; TestFlight and App Store builds need the production endpoint (leave unset).',
    helpUrl:
      'https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns',
    required: false,
    example: 'true',
  },
  {
    key: 'APNS_BASE_URL',
    description:
      'APNs base URL — Optional. Overrides the APNs endpoint (for example an HTTP/2 mock server); takes precedence over APNS_SANDBOX.',
    helpUrl:
      'https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns',
    required: false,
    example: 'https://api.sandbox.push.apple.com',
  },
]

registerSecrets(pushNotificationsApnsSecretDefinitions)
