/**
 * Firebase Auth secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Firebase Auth external-auth bond. */
export const externalAuthFirebaseSecretDefinitions: SecretDefinition[] = [
  {
    key: 'FIREBASE_PROJECT_ID',
    description:
      "Firebase project ID — Firebase console → Project settings → General → Project ID (the projectId in the app's firebaseConfig). A public value; ID tokens are accepted only for this project.",
    helpUrl: 'https://console.firebase.google.com/project/_/settings/general',
    required: true,
    example: 'my-app-12345',
  },
  {
    key: 'FIREBASE_WEB_API_KEY',
    description:
      "Firebase Web API key — Optional. Firebase console → Project settings → General → Web API Key (the apiKey in the app's firebaseConfig). When set, each verified token is also checked with Identity Toolkit, so disabled, deleted and revoked accounts are rejected.",
    helpUrl: 'https://console.firebase.google.com/project/_/settings/general',
    required: false,
    example: 'AIzaSy....',
  },
  {
    key: 'FIREBASE_JWKS_URL',
    description:
      "Firebase signing keys URL — Optional. Where Google's public signing keys are fetched from (a JWK Set or an X.509 certificate map, over https). Leave unset to use Google's endpoint.",
    helpUrl:
      'https://firebase.google.com/docs/auth/admin/verify-id-tokens#verify_id_tokens_using_a_third-party_jwt_library',
    required: false,
    example:
      'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com',
  },
]

registerSecrets(externalAuthFirebaseSecretDefinitions)
