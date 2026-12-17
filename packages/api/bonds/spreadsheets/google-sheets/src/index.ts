/**
 * Google Sheets provider for `@molecule/api-spreadsheets`.
 *
 * @see https://developers.google.com/workspace/sheets/api/reference/rest
 *
 * @example
 * ```typescript
 * import { a1Range, appendRows, readRange, setProvider } from '@molecule/api-spreadsheets'
 * import { createProvider } from '@molecule/api-spreadsheets-google-sheets'
 *
 * // Bond once at startup. Credentials come from GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON
 * // (read on each call). Sanitize because the rows below hold user input.
 * setProvider(createProvider({ sanitizeFormulas: true }))
 *
 * // Share the spreadsheet with the key's client_email (Editor) first.
 * const spreadsheetId = process.env.ORDERS_SPREADSHEET_ID as string
 *
 * // Export an order. Wrap sheet sync so a Google outage never fails the order.
 * try {
 *   await appendRows(spreadsheetId, a1Range('Orders', 'A:D'), [
 *     ['A-1001', 'Ada Lovelace', 1200, true],
 *   ])
 * } catch (error) {
 *   console.error('Sheet export failed; retry later', error)
 * }
 *
 * const rows = await readRange(spreadsheetId, a1Range('Orders', 'A2:D'))
 * ```
 * @remarks
 * - **Zero dependencies — talks to the Sheets API v4 with the runtime's
 *   global `fetch`** (`https://sheets.googleapis.com/v4`, 15 s timeout,
 *   `redirect: 'error'` so a token is never replayed to another host) and
 *   signs service account JWTs with `node:crypto`.
 * - **Credentials, first match wins:** `createProvider({ accessToken })`
 *   (a token or a function returning one; never refreshed), then
 *   `createProvider({ serviceAccountJson })`, then `createProvider({ oauth })`,
 *   then `GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON` (the key file as raw JSON or
 *   base64), then `GOOGLE_SHEETS_CLIENT_ID` + `GOOGLE_SHEETS_CLIENT_SECRET` +
 *   `GOOGLE_SHEETS_REFRESH_TOKEN`. The environment is read on EACH call,
 *   never at import time. Nothing configured throws a tagged config-missing
 *   error (clean 503 / `config.notConfigured`) naming the variable to set.
 * - **A service account sees only spreadsheets shared with its
 *   `client_email`** (Editor to write) and needs the Google Sheets API
 *   enabled in its project; otherwise Google answers 403 and the error says
 *   which fix applies. Tokens use the
 *   `https://www.googleapis.com/auth/spreadsheets` scope.
 * - **Access tokens are cached in memory** per credential (keyed by a hash,
 *   never the secret) and replaced a minute before they expire; concurrent
 *   calls share one token request. A 401 on a cached token mints a new one
 *   and resends the call once. `clearAccessTokenCache()` forgets them all.
 * - **`spreadsheetId` is the id, not the URL**: the part of the URL between
 *   `/d/` and `/edit`. Passing the URL throws a `TypeError` that names the
 *   id to pass. Ranges are percent-encoded as one path segment, so any sheet
 *   title is safe; build them with `a1Range()` from
 *   `@molecule/api-spreadsheets`.
 * - **Writes are `RAW` by default**: strings are stored exactly as given,
 *   so user text never becomes a formula in the sheet. `valueInputOption:
 *   'USER_ENTERED'` parses strings like the Sheets UI (formulas, dates,
 *   currency) — use it only for values your own code builds.
 * - **`sanitizeFormulas: true` neutralizes formula injection** (OWASP CSV
 *   injection): written strings starting with `=`, `+`, `-`, `@`, tab, CR or
 *   LF (or a full-width `=`, `+`, `-`, `@`) get a leading `'`. With `RAW`
 *   the `'` is stored and shown, and the text stays inert when the sheet is
 *   exported to CSV and opened in Excel; with `USER_ENTERED` Sheets hides the
 *   `'` and keeps the cell as text. Pass numbers as numbers, or `-5` written
 *   as the string `'-5'` becomes `'-5` text. Off by default; turn it on
 *   whenever written text comes from users. `sanitizeFormula()` is exported
 *   for other exports (CSV files).
 * - **Cells on write**: `null` empties the cell (sent as `''`); `undefined`,
 *   `NaN`, `Infinity`, `Date`s, objects and sparse-array holes throw a
 *   `TypeError` naming the cell (`values[2][0]`) before anything is sent.
 *   Empty `values` resolves without a request.
 * - **Cells on read** (`valueRenderOption: 'UNFORMATTED_VALUE'` by
 *   default): numbers and booleans typed, dates as their displayed text,
 *   empty cells `null`, every row padded to the widest row; Google leaves
 *   out empty trailing rows and columns, so an empty range reads as `[]`.
 * - **`appendRows()` inserts rows** (`insertDataOption=INSERT_ROWS`) after
 *   the table Google finds in the range, so nothing below it is overwritten.
 * - **Failures throw `GoogleSheetsApiError`** — non-2xx, network failure,
 *   timeout, or an unreadable body, from the Sheets API or the token
 *   endpoint — carrying `status`, Google's `code` (`PERMISSION_DENIED`,
 *   `NOT_FOUND`, `invalid_grant`, …), `reason` (`SERVICE_DISABLED`,
 *   `RATE_LIMIT_EXCEEDED`, …) and `operation`, after reporting the class
 *   through `trackBondFailure`. Its message adds the likely fix for 401, 403,
 *   404, an unparsable range and 429. It is deliberately NOT tagged with
 *   `statusCode` / `errorKey`, so the API middleware returns its generic
 *   500. Nothing is retried except the one 401 resend above.
 * - **`GOOGLE_SHEETS_BASE_URL`** replaces the API base (version included)
 *   for an egress proxy or test double; it must be https:// (http:// only
 *   for localhost). The token endpoint is always
 *   `https://oauth2.googleapis.com/token`.
 *
 * @module
 */

export type { AccessToken, AccessTokenSource, ServiceAccountKey } from './auth.js'
export {
  clearAccessTokenCache,
  createTokenSource,
  GOOGLE_SHEETS_SCOPE,
  GOOGLE_TOKEN_URL,
  parseServiceAccountJson,
  signServiceAccountJwt,
  TOKEN_EXPIRY_SKEW_MS,
} from './auth.js'
export * from './browser-guard.js'
export type { SheetsRequest } from './client.js'
export { GOOGLE_SHEETS_DEFAULT_BASE_URL, sheetsRequest } from './client.js'
export type { HttpResult } from './http.js'
export { GOOGLE_SHEETS_TIMEOUT_MS, GoogleSheetsApiError } from './http.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
export type { WireCellValue } from './values.js'
export { sanitizeFormula } from './values.js'
