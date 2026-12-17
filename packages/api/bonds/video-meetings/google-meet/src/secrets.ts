/**
 * Google Meet video-meetings bond secret definitions — self-registered at import time so
 * the runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Two credential modes are alternatives, so no single key is required on its own:
 * the OAuth trio (`GOOGLE_MEET_CLIENT_ID` + `GOOGLE_MEET_CLIENT_SECRET` +
 * `GOOGLE_MEET_REFRESH_TOKEN`) or a service account (`GOOGLE_MEET_SERVICE_ACCOUNT_JSON`,
 * usually with `GOOGLE_MEET_IMPERSONATE_EMAIL`). With neither set, the first call
 * throws `configNotConfiguredError('GOOGLE_MEET_CLIENT_ID', …)`.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions read by the Google Meet video-meetings bond. */
export const videoMeetingsGoogleMeetSecretDefinitions: SecretDefinition[] = [
  {
    key: 'GOOGLE_MEET_CLIENT_ID',
    description:
      'Google OAuth client ID — Google Cloud Console → APIs & Services → Credentials → Create credentials → OAuth client ID (Web application), with the Google Calendar API enabled. Used with GOOGLE_MEET_CLIENT_SECRET and GOOGLE_MEET_REFRESH_TOKEN; set GOOGLE_MEET_SERVICE_ACCOUNT_JSON instead to use a service account.',
    helpUrl: 'https://console.cloud.google.com/apis/credentials',
    required: false,
    example: '1234567890-abc123def456.apps.googleusercontent.com',
  },
  {
    key: 'GOOGLE_MEET_CLIENT_SECRET',
    description:
      'Google OAuth client secret — The client secret of the same OAuth client (Credentials → your OAuth client → Client secrets).',
    helpUrl: 'https://console.cloud.google.com/apis/credentials',
    required: false,
    example: 'GOCSPX-....',
  },
  {
    key: 'GOOGLE_MEET_REFRESH_TOKEN',
    description:
      'Google OAuth refresh token — Authorize the calendar owner once with your OAuth client, the https://www.googleapis.com/auth/calendar.events scope and offline access (the OAuth 2.0 Playground with "Use your own OAuth credentials" works), then copy the refresh token. Publish the OAuth consent screen: tokens from apps left in Testing expire after 7 days.',
    helpUrl: 'https://developers.google.com/oauthplayground',
    required: false,
    example: '1//0g....',
  },
  {
    key: 'GOOGLE_MEET_SERVICE_ACCOUNT_JSON',
    description:
      'Google service account key JSON — Alternative to the OAuth trio. IAM & Admin → Service Accounts → your account → Keys → Add key → JSON; paste the whole file as one line. Creating Meet links needs Google Workspace domain-wide delegation for the calendar.events scope and GOOGLE_MEET_IMPERSONATE_EMAIL.',
    helpUrl: 'https://console.cloud.google.com/iam-admin/serviceaccounts',
    required: false,
    example:
      '{"type":"service_account","client_email":"meet@your-project.iam.gserviceaccount.com","private_key":"<pkcs8-pem-private-key-with-escaped-newlines>","token_uri":"https://oauth2.googleapis.com/token"}',
  },
  {
    key: 'GOOGLE_MEET_IMPERSONATE_EMAIL',
    description:
      'Google Workspace user to impersonate — Optional, with GOOGLE_MEET_SERVICE_ACCOUNT_JSON: the user whose calendar hosts the meetings. Grant the service account domain-wide delegation for https://www.googleapis.com/auth/calendar.events in the Admin console (Security → API controls → Domain-wide delegation).',
    helpUrl: 'https://admin.google.com/ac/owl/domainwidedelegation',
    required: false,
    example: 'host@example.com',
  },
  {
    key: 'GOOGLE_MEET_CALENDAR_ID',
    description:
      'Google Calendar ID for meetings — Optional. The calendar that holds meetings created for the user "me" (Calendar settings → Integrate calendar → Calendar ID); defaults to the authenticated user\'s primary calendar.',
    helpUrl: 'https://calendar.google.com/calendar/r/settings',
    required: false,
    example: 'primary',
    default: 'primary',
  },
]

registerSecrets(videoMeetingsGoogleMeetSecretDefinitions)
