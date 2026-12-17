/**
 * Google Meet bond endpoint constants.
 *
 * @module
 */

/**
 * Google Calendar API v3 base URL — the API that creates Google Meet links (as conference
 * data on calendar events). Override with `GOOGLE_MEET_BASE_URL` or `config.baseUrl`.
 */
export const GOOGLE_MEET_DEFAULT_BASE_URL = 'https://www.googleapis.com/calendar/v3'

/**
 * Google's OAuth 2.0 token endpoint, used for both the refresh-token grant and the
 * service-account JWT-bearer grant. Override with `config.tokenUrl` (a service account's
 * own `token_uri` is honoured too).
 */
export const GOOGLE_MEET_DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token'

/**
 * OAuth scope the bond requests for service-account tokens. A refresh token must have been
 * granted this scope (or the broader `https://www.googleapis.com/auth/calendar`).
 */
export const GOOGLE_MEET_CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events'
