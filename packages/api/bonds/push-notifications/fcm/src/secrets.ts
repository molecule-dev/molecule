/**
 * FCM push notification secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can report configuration
 * guidance and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions for the Firebase Cloud Messaging (FCM HTTP v1) push bond. */
export const pushNotificationsFcmSecretDefinitions: SecretDefinition[] = [
  {
    key: 'FCM_SERVICE_ACCOUNT_JSON',
    description:
      'Firebase service account JSON — Full JSON string of a Firebase Admin service account key (alternative to setting FCM_PROJECT_ID, FCM_CLIENT_EMAIL, and FCM_PRIVATE_KEY separately).',
    required: false,
  },
  {
    key: 'FCM_PROJECT_ID',
    description:
      'Firebase project ID — Project ID from Firebase Console (used with FCM_CLIENT_EMAIL and FCM_PRIVATE_KEY).',
    required: false,
  },
  {
    key: 'FCM_CLIENT_EMAIL',
    description:
      'Firebase service account email — Client email from the Firebase service account key.',
    required: false,
    example: 'firebase-adminsdk@your-project.iam.gserviceaccount.com',
  },
  {
    key: 'FCM_PRIVATE_KEY',
    description:
      'Firebase service account private key — PEM-encoded RSA private key from the Firebase service account JSON (literal \\n escapes are supported).',
    required: false,
  },
]

registerSecrets(pushNotificationsFcmSecretDefinitions)
