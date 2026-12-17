/**
 * Okta HTTP client — configuration resolution (domain, authorization server,
 * endpoints), a thin `fetch` wrapper and the bond's API error.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { OKTA_AUTH_SERVER_ID_PATTERN, OKTA_DOMAIN_PATTERN } from './secrets.js'

/** The authorization server used when `OKTA_AUTH_SERVER_ID` is not set. */
export const OKTA_DEFAULT_AUTH_SERVER_ID = 'default'

/** How long one Okta call may take before it is aborted, in milliseconds. */
export const OKTA_TIMEOUT_MS = 10_000

/** The bond id reported to `trackBondFailure`. */
const BOND_ID = 'sso-okta'

/** The human label used in "not configured" errors. */
const CAPABILITY = 'Okta SSO'

/** The hosts `OKTA_BASE_URL` may name over plain `http` (a local test double). */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]'])

/** Token-response fields that must never reach an error, a log or telemetry. */
const TOKEN_FIELDS: readonly string[] = [
  'access_token',
  'id_token',
  'refresh_token',
  'device_secret',
]

/**
 * Okta gave no usable answer: a non-2xx response, a network failure or
 * timeout, a body that is not the expected object, or an ID token / userinfo
 * response that failed verification.
 *
 * `status` is the HTTP status (`undefined` when no response arrived or the
 * failure is a verification failure), `code` is the error code — Okta's OAuth
 * `error` (e.g. `'invalid_grant'` for an expired, reused or foreign
 * authorization code or a wrong PKCE verifier, `'invalid_client'` for a wrong
 * client secret), Okta's API `errorCode`, the `WWW-Authenticate` error of
 * `/userinfo`, or one of the bond's own codes (`'invalid_id_token'`,
 * `'invalid_userinfo'`, `'missing_email'`, `'missing_idp'`,
 * `'invalid_response'`) — and `body` is the parsed response body with every
 * token redacted. Deliberately NOT tagged with `statusCode` / `errorKey`:
 * Okta's status describes OUR request to Okta, not the caller's request to
 * the app, so the API middleware must fall through to its generic 500 rather
 * than echo it.
 */
export class OktaApiError extends Error {
  /** HTTP status of the Okta response; `undefined` when none applies. */
  readonly status: number | undefined
  /** The error code (Okta's or the bond's), when known. */
  readonly code: string | undefined
  /** The parsed response body (tokens redacted), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for an Okta call that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The response status, error code, body, and underlying cause.
   * @param details.status - HTTP status of the response, if one applies.
   * @param details.code - The error code, if known.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: { status?: number; code?: string; body?: unknown; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'OktaApiError'
    this.status = details.status
    this.code = details.code
    this.body = details.body
  }
}

/** The bond operations that can fail (the `operation` reported to telemetry). */
export type OktaOperation = 'exchangeCode' | 'getJwks' | 'getUserInfo' | 'verifyIdToken'

/** The resolved Okta configuration: where to send requests and which issuer to trust. */
export interface OktaConfig {
  /** `OKTA_DOMAIN`, trimmed and lowercased. */
  domain: string
  /** `OKTA_AUTH_SERVER_ID`, or {@link OKTA_DEFAULT_AUTH_SERVER_ID}. */
  authServerId: string
  /** The `iss` every ID token must carry: `https://<domain>/oauth2/<authServerId>`. */
  issuer: string
  /** `OKTA_BASE_URL` (without a trailing slash) or `https://<domain>`. */
  baseUrl: string
  /** `<baseUrl>/oauth2/<authServerId>/v1/authorize`. */
  authorizeUrl: string
  /** `<baseUrl>/oauth2/<authServerId>/v1/token`. */
  tokenUrl: string
  /** `<baseUrl>/oauth2/<authServerId>/v1/keys` (the JWKS). */
  keysUrl: string
  /** `<baseUrl>/oauth2/<authServerId>/v1/userinfo`. */
  userInfoUrl: string
}

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a non-null object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reads a non-empty string property from a parsed body.
 * @param record - The parsed JSON object.
 * @param key - The property to read.
 * @returns The string, or `undefined` when it is absent, empty or not a string.
 */
export const stringOf = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Returns a copy of a parsed body with every token field replaced by
 * `'[redacted]'`, so an error carrying it can be logged safely.
 * @param body - The parsed body.
 * @returns The redacted copy (non-objects are returned unchanged).
 */
export const redactTokens = (body: unknown): unknown => {
  if (!isRecord(body)) return body
  const copy: Record<string, unknown> = { ...body }
  for (const field of TOKEN_FIELDS) {
    if (field in copy) copy[field] = '[redacted]'
  }
  return copy
}

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (an HTML gateway page, plain text) is
    // reported by the caller via the raw text, so there is nothing to log here.
    return undefined
  }
}

/**
 * Reads and checks `OKTA_DOMAIN` on each call (late secrets resolution is
 * honored). The value is never echoed in errors: a mistaken value can carry
 * credentials.
 * @returns The trimmed, lowercased hostname.
 * @throws {Error} A tagged config-missing error (503) when it is not set.
 * @throws {Error} When it is not a bare hostname (it has a scheme, path,
 *   query, port or credentials, or is no DNS hostname at all).
 */
export const resolveOktaDomain = (): string => {
  const raw = process.env.OKTA_DOMAIN?.trim()
  if (!raw) throw configNotConfiguredError('OKTA_DOMAIN', CAPABILITY)

  let problem: string | undefined
  if (raw.includes('://')) problem = 'has a scheme (drop "https://")'
  else if (raw.includes('@')) problem = 'has credentials'
  else if (/[/?#\\]/.test(raw)) problem = 'has a path, query or fragment'
  else if (raw.includes(':')) problem = 'has a port or scheme'
  else if (!new RegExp(OKTA_DOMAIN_PATTERN).test(raw)) problem = 'is not a DNS hostname'

  if (problem) {
    throw new Error(
      `OKTA_DOMAIN must be your Okta org's hostname only, such as dev-123456.okta.com; ` +
        `the value set ${problem}. Fix it in api/.env (a proxy or test-double URL goes in ` +
        'OKTA_BASE_URL instead).',
    )
  }
  return raw.toLowerCase()
}

/**
 * Reads and checks `OKTA_AUTH_SERVER_ID` on each call.
 * @returns The authorization server ID, or {@link OKTA_DEFAULT_AUTH_SERVER_ID}.
 * @throws {Error} When it holds anything but letters and digits.
 */
export const resolveAuthServerId = (): string => {
  const raw = process.env.OKTA_AUTH_SERVER_ID?.trim()
  if (!raw) return OKTA_DEFAULT_AUTH_SERVER_ID
  if (!new RegExp(OKTA_AUTH_SERVER_ID_PATTERN).test(raw)) {
    throw new Error(
      'OKTA_AUTH_SERVER_ID must be "default" or an Okta authorization server ID such as ' +
        `aus1a2b3c4d5e6f7g8h9 (letters and digits only); got ${JSON.stringify(raw.slice(0, 64))}. ` +
        'Fix or unset it in api/.env.',
    )
  }
  return raw
}

/**
 * Reads and checks `OKTA_BASE_URL` on each call.
 * @param domain - The checked `OKTA_DOMAIN`, used when `OKTA_BASE_URL` is not set.
 * @returns The base URL without a trailing slash.
 * @throws {Error} When `OKTA_BASE_URL` is not an absolute URL, carries
 *   credentials, a query or a fragment, or uses plain `http` for a host other
 *   than localhost.
 */
export const resolveBaseUrl = (domain: string): string => {
  const raw = process.env.OKTA_BASE_URL?.trim()
  if (!raw) return `https://${domain}`

  let url: URL | undefined
  try {
    url = new URL(raw)
  } catch (_error) {
    // Intentional: reported below as a configuration error naming the variable.
    url = undefined
  }
  let problem: string | undefined
  if (!url) problem = 'is not an absolute URL'
  else if (url.username || url.password) problem = 'has credentials'
  else if (url.search || url.hash || raw.includes('?') || raw.includes('#')) {
    problem = 'has a query or fragment'
  } else if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    problem = 'uses http for a host other than localhost'
  } else if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    problem = 'is not an http(s) URL'
  }
  if (!url || problem) {
    throw new Error(
      `OKTA_BASE_URL must be an absolute https URL such as https://login.example.com ` +
        `(http only for localhost); the value set ${problem ?? 'is not valid'}. Fix or unset ` +
        'it in api/.env.',
    )
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '')
}

/**
 * Resolves the full Okta configuration from the environment on each call.
 * @returns The domain, authorization server, trusted issuer and endpoints.
 * @throws {Error} A tagged config-missing error (503) when `OKTA_DOMAIN` is
 *   not set, or a configuration error naming the variable that is malformed.
 */
export const resolveOktaConfig = (): OktaConfig => {
  const domain = resolveOktaDomain()
  const authServerId = resolveAuthServerId()
  const baseUrl = resolveBaseUrl(domain)
  const endpoint = `${baseUrl}/oauth2/${authServerId}/v1`
  return {
    domain,
    authServerId,
    issuer: `https://${domain}/oauth2/${authServerId}`,
    baseUrl,
    authorizeUrl: `${endpoint}/authorize`,
    tokenUrl: `${endpoint}/token`,
    keysUrl: `${endpoint}/keys`,
    userInfoUrl: `${endpoint}/userinfo`,
  }
}

/**
 * Reads `OKTA_CLIENT_ID` on each call.
 * @returns The client ID.
 * @throws {Error} A tagged config-missing error (503) when it is not set.
 */
export const requireClientId = (): string => {
  const clientId = process.env.OKTA_CLIENT_ID?.trim()
  if (!clientId) throw configNotConfiguredError('OKTA_CLIENT_ID', CAPABILITY)
  return clientId
}

/**
 * Reads `OKTA_CLIENT_SECRET` on each call.
 * @returns The client secret.
 * @throws {Error} A tagged config-missing error (503) when it is not set.
 */
export const requireClientSecret = (): string => {
  const clientSecret = process.env.OKTA_CLIENT_SECRET?.trim()
  if (!clientSecret) throw configNotConfiguredError('OKTA_CLIENT_SECRET', CAPABILITY)
  return clientSecret
}

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported (the failure class and an error code
 * or reason) — never an authorization code, token, secret or profile.
 * @param operation - The bond operation that failed.
 * @param name - The failure class (e.g. `OktaHttp401`, `OktaTimeout`).
 * @param error - The error about to be thrown.
 * @param detail - The reason to report; defaults to the error's `code`.
 * @returns The same error.
 */
export const failure = (
  operation: OktaOperation,
  name: string,
  error: OktaApiError,
  detail: string | undefined = error.code,
): OktaApiError => {
  trackBondFailure({
    bond: BOND_ID,
    operation,
    error: { name },
    ...(detail ? { detail } : {}),
  })
  return error
}

/**
 * Builds (and reports) the error for a 2xx response whose body is not what
 * the operation expects.
 * @param operation - The bond operation.
 * @param status - The HTTP status of the response.
 * @param body - The parsed body (tokens are redacted before it is attached).
 * @param reason - What is wrong with it, for the message.
 * @returns The error to throw.
 */
export const invalidResponse = (
  operation: OktaOperation,
  status: number,
  body: unknown,
  reason = 'a body the bond could not read',
): OktaApiError =>
  failure(
    operation,
    'OktaInvalidResponse',
    new OktaApiError(`Okta ${operation} returned ${reason}`, {
      status,
      code: 'invalid_response',
      body: redactTokens(body),
    }),
  )

/**
 * Encodes one value the way `application/x-www-form-urlencoded` does, as
 * RFC 6749 §2.3.1 requires for HTTP Basic client credentials.
 * @param value - The client ID or secret.
 * @returns The encoded value.
 */
const formEncode = (value: string): string => new URLSearchParams([['', value]]).toString().slice(1)

/**
 * Builds the `Authorization: Basic …` value for `client_secret_basic`.
 * @param clientId - `OKTA_CLIENT_ID`.
 * @param clientSecret - `OKTA_CLIENT_SECRET`.
 * @returns The header value.
 */
export const basicAuthorization = (clientId: string, clientSecret: string): string =>
  `Basic ${Buffer.from(`${formEncode(clientId)}:${formEncode(clientSecret)}`).toString('base64')}`

/** One call to Okta. */
export interface OktaRequest {
  /** The bond operation (for errors and telemetry). */
  operation: OktaOperation
  /** The HTTP method. */
  method: 'GET' | 'POST'
  /** The absolute endpoint URL (from {@link resolveOktaConfig}). */
  url: string
  /** A form-encoded request body. */
  form?: URLSearchParams
  /** The `Authorization` header value (Basic client credentials or a Bearer token). */
  authorization?: string
  /**
   * Error codes that describe the END USER's request rather than a fault (an
   * expired authorization code): still thrown, but not reported to bond
   * telemetry.
   */
  expectedErrorCodes?: readonly string[]
}

/**
 * Reads the `error` of a `WWW-Authenticate: Bearer error="…"` header.
 * @param header - The header value, if any.
 * @returns The error code, or `undefined`.
 */
const wwwAuthenticateError = (header: string | null): string | undefined =>
  header ? /\berror="([^"]+)"/.exec(header)?.[1] : undefined

/**
 * Calls Okta and returns the parsed JSON body of a 2xx response.
 *
 * Every request uses `redirect: 'error'` (a redirect never carries the client
 * secret or an access token anywhere else) and an {@link OKTA_TIMEOUT_MS}
 * timeout.
 *
 * @param request - The call to make.
 * @returns The HTTP status and the parsed JSON body (a non-JSON body as its
 *   first 500 characters; `undefined` when empty).
 * @throws {OktaApiError} On a non-2xx response, a network failure or a timeout.
 */
export async function oktaRequest(
  request: OktaRequest,
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (request.authorization) headers.Authorization = request.authorization
  if (request.form) headers['Content-Type'] = 'application/x-www-form-urlencoded'

  let response: Response
  let text: string
  try {
    response = await fetch(request.url, {
      method: request.method,
      redirect: 'error',
      headers,
      ...(request.form ? { body: request.form.toString() } : {}),
      signal: AbortSignal.timeout(OKTA_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      request.operation,
      timedOut ? 'OktaTimeout' : 'OktaNetworkError',
      new OktaApiError(
        timedOut
          ? `Okta ${request.operation} timed out after ${OKTA_TIMEOUT_MS} ms`
          : `Okta ${request.operation} request failed before a response arrived`,
        { cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  // A non-JSON body is kept as its first 500 characters, for diagnosis.
  const body = parsed ?? (text.slice(0, 500) || undefined)

  if (response.ok) return { status: response.status, body }

  // OAuth endpoints answer `{ error, error_description }`, Okta's API
  // `{ errorCode, errorSummary }`, and /userinfo often only a
  // `WWW-Authenticate` header. The description is kept in `body` only: it
  // can quote the authorization code back.
  const code =
    (isRecord(parsed) ? (stringOf(parsed, 'error') ?? stringOf(parsed, 'errorCode')) : undefined) ??
    wwwAuthenticateError(response.headers.get('WWW-Authenticate'))
  const error = new OktaApiError(
    `Okta ${request.operation} failed: HTTP ${response.status}${code ? ` (${code})` : ''}`,
    { status: response.status, code, body: redactTokens(body) },
  )
  if (code && request.expectedErrorCodes?.includes(code)) throw error
  throw failure(request.operation, `OktaHttp${response.status}`, error)
}
