/**
 * Google Meet video meetings provider configuration types.
 *
 * @module
 */

/**
 * A Google OAuth access token, or a sync/async function that returns one per request
 * (for example, the signed-in user's own token with the `calendar.events` scope).
 */
export type GoogleMeetAccessToken = string | (() => string | Promise<string>)

/**
 * The fields of a Google service account key file (the JSON downloaded from IAM & Admin →
 * Service Accounts → Keys) that the bond reads.
 */
export interface GoogleServiceAccountKey {
  /** Key type; `service_account` for service account keys. */
  type?: string

  /** The Google Cloud project that owns the service account. */
  project_id?: string

  /** Key id, sent as the JWT `kid` header when present. */
  private_key_id?: string

  /** PEM-encoded RSA private key used to sign the RS256 JWT assertion. */
  private_key: string

  /** The service account's email, used as the JWT issuer. */
  client_email: string

  /** Token endpoint for the JWT-bearer grant. Defaults to Google's OAuth 2.0 token endpoint. */
  token_uri?: string
}

/**
 * Configuration for the Google Meet video meetings provider. Every field is optional:
 * credentials not given here are read from the environment on each call, never at import
 * time.
 *
 * Credentials are chosen in this order:
 *
 * 1. `accessToken` — used as-is (no token exchange, no caching).
 * 2. `serviceAccountJson` — RS256 JWT-bearer grant (optionally impersonating `impersonateEmail`).
 * 3. `refreshToken` — OAuth refresh-token grant with `clientId`/`clientSecret` from config or env.
 * 4. `GOOGLE_MEET_SERVICE_ACCOUNT_JSON` (+ `GOOGLE_MEET_IMPERSONATE_EMAIL`).
 * 5. `GOOGLE_MEET_CLIENT_ID` + `GOOGLE_MEET_CLIENT_SECRET` + `GOOGLE_MEET_REFRESH_TOKEN`.
 *
 * Exchanged access tokens are cached until 60 seconds before they expire; a 401 from the
 * Calendar API clears the cache.
 */
export interface GoogleMeetVideoMeetingsConfig {
  /** A Google OAuth access token, or a resolver called before every request. */
  accessToken?: GoogleMeetAccessToken

  /** OAuth client id. Defaults to `process.env.GOOGLE_MEET_CLIENT_ID`. */
  clientId?: string

  /** OAuth client secret. Defaults to `process.env.GOOGLE_MEET_CLIENT_SECRET`. */
  clientSecret?: string

  /**
   * OAuth refresh token of the calendar owner (granted the `calendar.events` scope).
   * Defaults to `process.env.GOOGLE_MEET_REFRESH_TOKEN`.
   */
  refreshToken?: string

  /**
   * A service account key, as the raw JSON string or the parsed object. Defaults to
   * `process.env.GOOGLE_MEET_SERVICE_ACCOUNT_JSON`.
   */
  serviceAccountJson?: string | GoogleServiceAccountKey

  /**
   * Google Workspace user the service account acts as (JWT `sub`; needs domain-wide
   * delegation). Defaults to `process.env.GOOGLE_MEET_IMPERSONATE_EMAIL`.
   */
  impersonateEmail?: string

  /**
   * Calendar that holds meetings for the user `'me'` and for bare meeting ids. Defaults to
   * `process.env.GOOGLE_MEET_CALENDAR_ID`, then `'primary'`.
   */
  calendarId?: string

  /**
   * Who Google emails about created, changed and deleted events with attendees. Omitted by
   * default, which Google treats as `'none'`.
   */
  sendUpdates?: 'all' | 'externalOnly' | 'none'

  /**
   * Google Calendar API base URL. Defaults to `process.env.GOOGLE_MEET_BASE_URL`, then
   * `https://www.googleapis.com/calendar/v3`.
   */
  baseUrl?: string

  /**
   * OAuth token endpoint. Defaults to the service account's `token_uri`, then
   * `https://oauth2.googleapis.com/token`.
   */
  tokenUrl?: string

  /** `fetch` implementation. Defaults to the global `fetch`, looked up on every request. */
  fetch?: typeof fetch

  /** Clock returning epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number
}

/**
 * The parsed error body of a failed Google request: a Calendar API error
 * (`{ error: { message, status, errors: [{ reason }] } }`) or an OAuth token error
 * (`{ error, error_description }`).
 */
export interface GoogleMeetErrorBody {
  /** Human-readable message (`error.message` or `error_description`), when present. */
  message: string | undefined

  /**
   * Machine-readable reason: the Calendar API's `errors[0].reason` (`notFound`,
   * `forbidden`, `rateLimitExceeded`, …) or the OAuth `error` (`invalid_grant`, …).
   */
  reason: string | undefined

  /** The Calendar API's canonical status (`NOT_FOUND`, `PERMISSION_DENIED`, …), when present. */
  status: string | undefined
}
