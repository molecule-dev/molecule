/**
 * Google Cloud Storage uploads secret definitions — self-registered at import
 * time so the runtime secrets registry (`@molecule/api-secrets`) can drive
 * boot-time configuration reports and actionable "not configured" errors.
 *
 * Content follows the fleet formula (`<Label> — <instructions>`), so packages
 * sharing a key register byte-identical definitions and registration order
 * never matters.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions read by the Google Cloud Storage uploads bond. */
export const uploadsGcsSecretDefinitions: SecretDefinition[] = [
  {
    key: 'GCS_BUCKET',
    description:
      'Google Cloud Storage bucket — Name of the bucket to store uploads in (Cloud Storage → Buckets → Create; keep public access prevention on).',
    helpUrl: 'https://console.cloud.google.com/storage/browser',
    required: true,
    example: 'my-app-uploads',
  },
  {
    key: 'GCS_SERVICE_ACCOUNT_JSON',
    description:
      'Google Cloud service account key — Full JSON of a service account key with the Storage Object User role on the bucket (IAM → Service Accounts → Keys → Add key → JSON). Alternative to GCS_CLIENT_EMAIL + GCS_PRIVATE_KEY.',
    helpUrl: 'https://console.cloud.google.com/iam-admin/serviceaccounts',
    required: false,
    example:
      '{"type":"service_account","client_email":"uploads@my-gcp-project.iam.gserviceaccount.com","private_key":"..."}',
  },
  {
    key: 'GCS_PROJECT_ID',
    description:
      'Google Cloud billing project — Optional. Only for a bucket with Requester Pays on: the project billed for each request (sent as userProject). Leave empty for a normal bucket.',
    helpUrl: 'https://console.cloud.google.com/home/dashboard',
    required: false,
    example: 'my-gcp-project',
  },
  {
    key: 'GCS_CLIENT_EMAIL',
    description:
      'Google Cloud service account email — client_email from the service account key (used with GCS_PRIVATE_KEY when GCS_SERVICE_ACCOUNT_JSON is not set).',
    helpUrl: 'https://console.cloud.google.com/iam-admin/serviceaccounts',
    required: false,
    example: 'uploads@my-gcp-project.iam.gserviceaccount.com',
  },
  {
    key: 'GCS_PRIVATE_KEY',
    description:
      'Google Cloud service account private key — private_key from the service account key, PEM-encoded (literal \\n escapes are supported; used with GCS_CLIENT_EMAIL).',
    helpUrl: 'https://console.cloud.google.com/iam-admin/serviceaccounts',
    required: false,
  },
  {
    key: 'GCS_BASE_URL',
    description:
      'Google Cloud Storage endpoint override — Optional. Base URL of a Cloud Storage emulator (e.g. fake-gcs-server) or a private endpoint; leave empty for https://storage.googleapis.com.',
    required: false,
    example: 'http://localhost:4443',
    default: 'https://storage.googleapis.com',
  },
]

registerSecrets(uploadsGcsSecretDefinitions)
