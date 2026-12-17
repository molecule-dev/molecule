/**
 * Configuration types for the Google Sheets provider.
 *
 * @module
 */

/**
 * How Google reads the strings you write.
 *
 * - `'RAW'` (default): stored exactly as given. `'=SUM(A1:A3)'` stays text
 *   and `'0012'` keeps its zeros, so user input can never become a formula.
 * - `'USER_ENTERED'`: parsed as if typed into the Sheets UI, so `'=SUM(…)'`
 *   becomes a formula and `'12/17/2026'` a date. Only for values your own
 *   code builds, and combine it with `sanitizeFormulas: true` whenever a
 *   value comes from a user.
 */
export type GoogleSheetsValueInputOption = 'RAW' | 'USER_ENTERED'

/**
 * How `readRange()` renders cells.
 *
 * - `'UNFORMATTED_VALUE'` (default): numbers and booleans typed, dates as
 *   their displayed text.
 * - `'FORMATTED_VALUE'`: every cell as the text shown in the UI (`'$1,200.00'`).
 * - `'FORMULA'`: a formula cell as its formula (`'=SUM(A1:A3)'`).
 */
export type GoogleSheetsValueRenderOption = 'UNFORMATTED_VALUE' | 'FORMATTED_VALUE' | 'FORMULA'

/**
 * OAuth 2.0 client credentials plus a user's refresh token, for acting as a
 * Google user instead of a service account.
 */
export interface GoogleSheetsOAuthCredentials {
  /** The OAuth client id (`….apps.googleusercontent.com`). */
  clientId: string
  /** The OAuth client secret. */
  clientSecret: string
  /** A refresh token granted with the `https://www.googleapis.com/auth/spreadsheets` scope. */
  refreshToken: string
}

/**
 * Options for `createProvider()`. Every credential falls back to the
 * environment, read on each call: `GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON`, or
 * `GOOGLE_SHEETS_CLIENT_ID` + `GOOGLE_SHEETS_CLIENT_SECRET` +
 * `GOOGLE_SHEETS_REFRESH_TOKEN`.
 */
export interface GoogleSheetsProviderOptions {
  /**
   * A ready OAuth access token, or a function returning one per call (when
   * your app already holds the user's Google token). Wins over every other
   * credential; it is never refreshed, so a function must return a current
   * token each time.
   */
  accessToken?: string | (() => string | Promise<string>)
  /** Service account key JSON (raw or base64). Wins over `GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON`. */
  serviceAccountJson?: string
  /** OAuth refresh-token credentials. Win over the `GOOGLE_SHEETS_CLIENT_*` / `GOOGLE_SHEETS_REFRESH_TOKEN` variables. */
  oauth?: GoogleSheetsOAuthCredentials
  /**
   * Neutralize spreadsheet formula injection: every written string starting
   * with `=`, `+`, `-`, `@`, a tab, a carriage return or a line feed (or a
   * full-width `=`, `+`, `-`, `@`) gets a leading `'`, so it stays text even
   * when the sheet is exported to CSV and opened in Excel. Turn it on when
   * written strings come from users. Default `false`.
   */
  sanitizeFormulas?: boolean
  /** How written strings are interpreted. Default `'RAW'`. */
  valueInputOption?: GoogleSheetsValueInputOption
  /** How read cells are rendered. Default `'UNFORMATTED_VALUE'`. */
  valueRenderOption?: GoogleSheetsValueRenderOption
}
