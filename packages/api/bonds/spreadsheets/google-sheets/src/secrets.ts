/**
 * Google Sheets secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Google Sheets bond. */
export const spreadsheetsGoogleSheetsSecretDefinitions: SecretDefinition[] = [
  {
    key: 'GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON',
    description:
      "Google service account key JSON — Google Cloud console → IAM & Admin → Service Accounts → your account → Keys → Add key → JSON; paste the whole file (raw JSON or base64). Enable the Google Sheets API in the same project, and SHARE every spreadsheet with the key's client_email (Editor to write, Viewer to read). Required unless you set GOOGLE_SHEETS_CLIENT_ID, GOOGLE_SHEETS_CLIENT_SECRET and GOOGLE_SHEETS_REFRESH_TOKEN instead. Server-side only: never send it to the browser.",
    helpUrl: 'https://developers.google.com/identity/protocols/oauth2/service-account',
    required: true,
    example:
      '{"type":"service_account","client_email":"sheets@my-project.iam.gserviceaccount.com","private_key_id":"…","private_key":"<pkcs8-pem-private-key-with-escaped-newlines>"}',
  },
  {
    key: 'GOOGLE_SHEETS_CLIENT_ID',
    description:
      'Google OAuth client id — Optional. Only to act as a Google user instead of a service account, together with GOOGLE_SHEETS_CLIENT_SECRET and GOOGLE_SHEETS_REFRESH_TOKEN. Google Cloud console → APIs & Services → Credentials → OAuth client ID.',
    helpUrl: 'https://developers.google.com/identity/protocols/oauth2/web-server',
    required: false,
    example: '123456789012-abc123def456.apps.googleusercontent.com',
  },
  {
    key: 'GOOGLE_SHEETS_CLIENT_SECRET',
    description:
      'Google OAuth client secret — Optional. The secret of GOOGLE_SHEETS_CLIENT_ID, shown next to it in the console. Server-side only.',
    helpUrl: 'https://developers.google.com/identity/protocols/oauth2/web-server',
    required: false,
    example: 'GOCSPX-...',
  },
  {
    key: 'GOOGLE_SHEETS_REFRESH_TOKEN',
    description:
      'Google OAuth refresh token — Optional. Granted to GOOGLE_SHEETS_CLIENT_ID by the Google user (offline access) with the https://www.googleapis.com/auth/spreadsheets scope. Server-side only.',
    helpUrl: 'https://developers.google.com/identity/protocols/oauth2/web-server#offline',
    required: false,
    example: '1//0g...',
  },
  {
    key: 'GOOGLE_SHEETS_BASE_URL',
    description:
      'Google Sheets API base URL — Optional. Replaces https://sheets.googleapis.com/v4 (an egress proxy or a test double); /spreadsheets/… paths are appended. Must be https:// (http:// only for localhost).',
    helpUrl: 'https://developers.google.com/workspace/sheets/api/reference/rest',
    required: false,
    example: 'https://sheets.googleapis.com/v4',
  },
]

registerSecrets(spreadsheetsGoogleSheetsSecretDefinitions)
