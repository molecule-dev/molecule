/**
 * Google Sheets HTTP client — a thin `fetch` wrapper around the Sheets API v4.
 *
 * Verified on Google's own pages, 2026-12-17:
 * - `GET …/values/{range}`, `PUT …/values/{range}`,
 *   `POST …/values/{range}:append` (`insertDataOption=INSERT_ROWS`, response
 *   `{ tableRange, updates: { updatedRange, updatedRows, … } }`),
 *   `POST …/values/{range}:clear` (formatting kept); written `null` is
 *   skipped and `''` empties a cell; reads leave out empty trailing rows and
 *   columns; `dateTimeRenderOption` is ignored for `FORMATTED_VALUE` —
 *   https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values
 * - `RAW` stores input as-is, `USER_ENTERED` parses it like the UI —
 *   https://developers.google.com/workspace/sheets/api/reference/rest/v4/ValueInputOption
 * - `spreadsheetUrl`, `sheets[].properties.{sheetId,title,gridProperties.{rowCount,columnCount}}` —
 *   https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets
 * - Error body `{ error: { code, message, status, details: [{ reason }] } }` —
 *   https://google.aip.dev/193; reasons `SERVICE_DISABLED`,
 *   `ACCESS_TOKEN_SCOPE_INSUFFICIENT`, `RATE_LIMIT_EXCEEDED` —
 *   https://github.com/googleapis/googleapis/blob/master/google/api/error_reason.proto
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { type AccessTokenSource, GOOGLE_SHEETS_SCOPE } from './auth.js'
import { failure, GoogleSheetsApiError, type HttpResult, isRecord, send, stringOf } from './http.js'

/** The Sheets API base URL, version included. Override with `GOOGLE_SHEETS_BASE_URL`. */
export const GOOGLE_SHEETS_DEFAULT_BASE_URL = 'https://sheets.googleapis.com/v4'

/** Hosts a plain `http://` base URL may point at (a local test double). */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/** Google spreadsheet ids are base64url text. */
const SPREADSHEET_ID_PATTERN = /^[A-Za-z0-9_-]+$/

/** Finds the id inside a pasted spreadsheet URL. */
const SPREADSHEET_URL_PATTERN = /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/

/**
 * Resolves the API base URL from the environment on each call (late secrets
 * resolution is honored), refusing anything a bearer token must not be sent
 * to.
 * @returns The base URL without a trailing slash.
 * @throws {Error} When `GOOGLE_SHEETS_BASE_URL` is not an https:// URL (http:// only for localhost) or carries a query or credentials.
 */
export const resolveBaseUrl = (): string => {
  const raw = process.env.GOOGLE_SHEETS_BASE_URL || GOOGLE_SHEETS_DEFAULT_BASE_URL
  let url: URL | undefined
  try {
    url = new URL(raw)
  } catch (_error) {
    // Intentional: reported below with the fix.
    url = undefined
  }
  const transportOk =
    url !== undefined &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)))
  if (!url || !transportOk || url.search || url.hash || url.username || url.password) {
    throw new Error(
      `GOOGLE_SHEETS_BASE_URL must be an https:// URL without a query or credentials (http:// only for localhost), such as ${GOOGLE_SHEETS_DEFAULT_BASE_URL}`,
    )
  }
  return url.href.replace(/\/+$/, '')
}

/**
 * Checks a spreadsheet id and builds its API path.
 * @param spreadsheetId - The id passed by the caller.
 * @returns `/spreadsheets/{id}`.
 * @throws {TypeError} When it is not a spreadsheet id (naming the id when a URL was passed).
 */
export const spreadsheetPath = (spreadsheetId: unknown): string => {
  if (typeof spreadsheetId === 'string' && SPREADSHEET_ID_PATTERN.test(spreadsheetId)) {
    return `/spreadsheets/${spreadsheetId}`
  }
  const fromUrl =
    typeof spreadsheetId === 'string' ? SPREADSHEET_URL_PATTERN.exec(spreadsheetId)?.[1] : undefined
  throw new TypeError(
    fromUrl
      ? `spreadsheetId must be the id, not the spreadsheet's URL: pass '${fromUrl}'`
      : "spreadsheetId must be a Google spreadsheet id: the part of the spreadsheet's URL between /d/ and /edit (letters, digits, - and _)",
  )
}

/**
 * Checks an A1 range and percent-encodes it as one path segment.
 * @param range - The range passed by the caller.
 * @returns The encoded segment.
 * @throws {TypeError} When it is empty, `.` / `..`, or not well-formed text.
 */
export const rangeSegment = (range: unknown): string => {
  if (typeof range !== 'string' || range.trim() === '' || range === '.' || range === '..') {
    throw new TypeError(
      "range must be an A1 range such as a1Range('Orders', 'A1:D10') (\"'Orders'!A1:D10\")",
    )
  }
  let encoded: string | undefined
  try {
    encoded = encodeURIComponent(range)
  } catch (_error) {
    // Intentional: only an unpaired surrogate makes encoding fail; reported below.
    encoded = undefined
  }
  if (encoded === undefined) {
    throw new TypeError('range must be well-formed text (it holds an unpaired surrogate)')
  }
  return encoded
}

/** One Sheets API call. */
export interface SheetsRequest {
  /** The provider operation making the call, for errors and telemetry. */
  operation: string
  /** HTTP method. */
  method: 'GET' | 'POST' | 'PUT'
  /** The path below the base URL, starting with `/`, with every segment already encoded. */
  path: string
  /** Query parameters. */
  query?: Record<string, string>
  /** JSON request body. */
  body?: unknown
}

/**
 * The fix to suggest for a Sheets API error, chosen from Google's answer.
 * @param status - HTTP status.
 * @param reason - Google's error reason.
 * @param message - Google's error message.
 * @returns A sentence starting with a space, or `''`.
 */
const apiHint = (
  status: number,
  reason: string | undefined,
  message: string | undefined,
): string => {
  if (reason === 'SERVICE_DISABLED') {
    return ' Enable the Google Sheets API in the Google Cloud project the credentials belong to (APIs & Services → Library → Google Sheets API).'
  }
  if (reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT') {
    return ` The access token lacks the ${GOOGLE_SHEETS_SCOPE} scope.`
  }
  if (status === 401) {
    return ' The access token was rejected: it is invalid, expired or revoked (a token passed as the accessToken option is never refreshed).'
  }
  if (status === 403) {
    return " Share the spreadsheet with the service account's client_email (Editor to write, Viewer to read), or with the Google user the OAuth token belongs to."
  }
  if (status === 404) {
    return " Check the spreadsheet id: the part of the spreadsheet's URL between /d/ and /edit."
  }
  if (status === 400 && message?.includes('Unable to parse range')) {
    return " Build the range with a1Range(sheetTitle, 'A1:C10') from @molecule/api-spreadsheets so the title is quoted, and check the sheet exists (getMetadata() lists the titles)."
  }
  if (status === 429) return ' Rate limited: back off and retry later.'
  return ''
}

/**
 * Builds (and reports) the error for a non-2xx Sheets API response.
 * @param operation - The provider operation.
 * @param result - The response.
 * @returns The error to throw.
 */
const apiError = (operation: string, result: HttpResult): GoogleSheetsApiError => {
  const error = isRecord(result.body) && isRecord(result.body.error) ? result.body.error : undefined
  const code = stringOf(error, 'status')
  const message = stringOf(error, 'message')
  const details = Array.isArray(error?.details) ? (error.details as unknown[]) : []
  const reason = details.map((detail) => stringOf(detail, 'reason')).find(Boolean)
  return failure(
    `GoogleSheetsHttp${result.status}`,
    new GoogleSheetsApiError(
      `Google Sheets API error ${result.status}${code ? ` (${code})` : ''} during ${operation}` +
        `${message ? `: ${message.slice(0, 300)}` : ''}.${apiHint(result.status, reason, message)}`,
      {
        operation,
        status: result.status,
        code,
        reason,
        body: result.body ?? (result.text.slice(0, 500) || undefined),
      },
    ),
  )
}

/**
 * Calls the Sheets API.
 *
 * The environment is read INSIDE the call — never at import time. Redirects
 * are refused so the bearer token is never replayed to another host. When
 * Google answers 401 to a minted token, the token is replaced and the call
 * is sent once more (a 401 means Google did not act on it).
 *
 * @param request - The method, path, query and body.
 * @param tokens - Where bearer tokens come from.
 * @returns The status and parsed body of a 2xx response.
 * @throws {Error} A tagged config-missing error when no credential is configured.
 * @throws {GoogleSheetsApiError} For a non-2xx response, a network failure or a timeout.
 */
export async function sheetsRequest(
  request: SheetsRequest,
  tokens: AccessTokenSource,
): Promise<HttpResult> {
  const search = new URLSearchParams(request.query ?? {}).toString()
  const url = `${resolveBaseUrl()}${request.path}${search ? `?${search}` : ''}`
  const body = request.body === undefined ? undefined : JSON.stringify(request.body)

  const call = (token: string): Promise<HttpResult> => {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    return send(
      url,
      { method: request.method, headers, ...(body === undefined ? {} : { body }) },
      request.operation,
      'api',
    )
  }

  let auth = await tokens.getToken(request.operation)
  let result = await call(auth.token)
  if (result.status === 401 && auth.refreshable) {
    auth = await tokens.getToken(request.operation, auth.token)
    result = await call(auth.token)
  }
  if (result.ok) return result
  throw apiError(request.operation, result)
}
