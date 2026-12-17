/**
 * DocuSign eSignature REST API v2.1 client: a thin `fetch` wrapper that adds
 * the account path, resolves authentication (a ready access token, or an
 * RS256 JWT Grant exchanged at the OAuth token endpoint and cached until
 * shortly before it expires), and turns non-2xx answers into
 * {@link DocuSignApiError}. Every failure emits `bond.failure` telemetry
 * before it is rethrown.
 *
 * @see https://developers.docusign.com/docs/esign-rest-api/reference/
 * @see https://developers.docusign.com/platform/auth/jwt-get-token/
 *
 * @module
 */

import { createHash, sign } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import type { DocuSignErrorBody } from './types.js'

/**
 * DocuSign's developer-sandbox REST base URL. Override with
 * `DOCUSIGN_BASE_URL` (production base URLs are account-specific, e.g.
 * `https://na1.docusign.net/restapi` — read yours from Apps and Keys).
 */
export const DOCUSIGN_DEFAULT_BASE_URL = 'https://demo.docusign.net/restapi'

/** OAuth host for JWT Grant when the base URL is the developer sandbox (`demo.docusign.net`). */
export const DOCUSIGN_DEMO_OAUTH_HOST = 'account-d.docusign.com'

/** OAuth host for JWT Grant for every production base URL. */
export const DOCUSIGN_PRODUCTION_OAUTH_HOST = 'account.docusign.com'

/** Scopes requested by the JWT Grant: send envelopes, acting as `DOCUSIGN_USER_ID`. */
const JWT_SCOPE = 'signature impersonation'

/** Lifetime requested for each JWT assertion, in seconds (DocuSign allows at most one hour). */
const JWT_LIFETIME_SECONDS = 3600

/** A cached access token is replaced this long before it expires. */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000

/** Telemetry bond id (`@molecule/api-` scope removed). */
const BOND_ID = 'esign-docusign'

/**
 * A non-2xx response from DocuSign (the REST API or the OAuth token endpoint).
 *
 * `status` is the HTTP status, `code` is DocuSign's machine-readable error
 * (`errorCode` such as `ENVELOPE_DOES_NOT_EXIST`, or the OAuth `error` such as
 * `consent_required`) when the body carried one, and `body` is the parsed
 * error body. Deliberately NOT tagged with `statusCode` / `errorKey`:
 * DocuSign's status describes OUR request to DocuSign (a 401 is a bad token),
 * not the caller's request to the app, so the API middleware must fall
 * through to its generic 500 rather than echo it.
 */
export class DocuSignApiError extends Error {
  /** HTTP status of the DocuSign response. */
  readonly status: number
  /** DocuSign's error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was JSON. */
  readonly body: DocuSignErrorBody | undefined

  /**
   * Builds the error from a non-2xx DocuSign response.
   *
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was JSON.
   * @param rawBody - The raw response text (used in the message when the body was not JSON).
   * @param hint - Optional fix instructions appended to the message.
   */
  constructor(status: number, body: DocuSignErrorBody | undefined, rawBody: string, hint?: string) {
    const code = body?.errorCode ?? body?.error
    const detail =
      body?.message ??
      body?.error_description ??
      (rawBody.trim().slice(0, 500) || 'no response body')
    super(
      `DocuSign API error ${status}${code ? ` (${code})` : ''}: ${detail}${hint ? ` ${hint}` : ''}`,
    )
    this.name = 'DocuSignApiError'
    this.status = status
    this.code = code
    this.body = body
  }
}

/**
 * Options for {@link docusignRequest}.
 */
export interface DocuSignRequestOptions {
  /** HTTP method. */
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  /**
   * Path below `/v2.1/accounts/{accountId}`, starting with `/`
   * (e.g. `/envelopes/{envelopeId}`). Encode path segments yourself.
   */
  path: string
  /** JSON request body (serialized with `JSON.stringify`). */
  body?: unknown
  /** `Accept` header; defaults to `application/json`. */
  accept?: string
  /** Telemetry operation name for `bond.failure`; defaults to `'request'`. */
  operation?: string
}

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 *
 * @param value - The parsed value.
 * @returns `true` for an object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 *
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
 * Narrows a parsed error response to DocuSign's REST or OAuth error shape.
 *
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): DocuSignErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  const body: DocuSignErrorBody = {}
  if (typeof parsed.errorCode === 'string') body.errorCode = parsed.errorCode
  if (typeof parsed.message === 'string') body.message = parsed.message
  if (typeof parsed.error === 'string') body.error = parsed.error
  if (typeof parsed.error_description === 'string') {
    body.error_description = parsed.error_description
  }
  return body
}

/**
 * Builds a {@link DocuSignApiError} from a non-2xx response.
 *
 * @param response - The failed response.
 * @param hint - Optional fix instructions appended to the message.
 * @returns The error to throw.
 */
const errorFromResponse = async (response: Response, hint?: string): Promise<DocuSignApiError> => {
  // Best-effort error body: if it cannot be read, the error still carries the HTTP status.
  const text = await response.text().catch((_error) => '')
  return new DocuSignApiError(response.status, toErrorBody(parseJson(text)), text, hint)
}

/**
 * Resolves the REST base URL from the environment on each call. Accepts both
 * documented forms — the Account Base URI (`https://na1.docusign.net`) and
 * the REST base path (`https://na1.docusign.net/restapi`, optionally ending in
 * `/v2.1`) — and returns the `/restapi` form without a trailing slash.
 *
 * @returns The REST base URL.
 * @throws {TypeError} When `DOCUSIGN_BASE_URL` is not an absolute URL.
 */
const resolveBaseUrl = (): string => {
  const configured = (process.env.DOCUSIGN_BASE_URL?.trim() || DOCUSIGN_DEFAULT_BASE_URL).replace(
    /\/+$/,
    '',
  )
  if (!URL.canParse(configured)) {
    throw new TypeError(
      'DOCUSIGN_BASE_URL must be an absolute URL such as https://na1.docusign.net/restapi.',
    )
  }
  const withoutVersion = configured.replace(/\/v2(?:\.1)?$/i, '')
  return /\/restapi$/i.test(withoutVersion) ? withoutVersion : `${withoutVersion}/restapi`
}

/**
 * Picks the OAuth host matching the REST environment: the developer sandbox
 * (`demo.docusign.net`) authenticates at `account-d.docusign.com`, every
 * production base URL at `account.docusign.com`.
 *
 * @param baseUrl - The resolved REST base URL.
 * @returns The OAuth host (no scheme).
 */
const resolveOAuthHost = (baseUrl: string): string => {
  const hostname = new URL(baseUrl).hostname.toLowerCase()
  return hostname === 'demo.docusign.net' || hostname.endsWith('.demo.docusign.net')
    ? DOCUSIGN_DEMO_OAUTH_HOST
    : DOCUSIGN_PRODUCTION_OAUTH_HOST
}

/** JWT Grant configuration read from the environment. */
interface JwtConfig {
  integrationKey: string
  userId: string
  privateKey: string
  oauthHost: string
}

/** An access token obtained through JWT Grant. */
interface CachedToken {
  cacheKey: string
  accessToken: string
  expiresAt: number
}

let cachedToken: CachedToken | undefined
let pendingToken: { cacheKey: string; promise: Promise<CachedToken> } | undefined

/**
 * Identifies one JWT Grant configuration, so a rotated key, user or
 * environment never reuses a token minted for the old one.
 *
 * @param config - The JWT Grant configuration.
 * @returns A stable cache key (the private key is hashed, never stored).
 */
const tokenCacheKey = (config: JwtConfig): string =>
  createHash('sha256')
    .update([config.oauthHost, config.integrationKey, config.userId, config.privateKey].join('\n'))
    .digest('hex')

/**
 * Builds the RS256-signed JWT assertion for DocuSign's JWT Grant.
 *
 * @param config - The JWT Grant configuration.
 * @returns The compact JWT.
 * @throws {Error} When `DOCUSIGN_PRIVATE_KEY` is not a usable RSA private key.
 */
const createJwtAssertion = (config: JwtConfig): string => {
  const issuedAt = Math.floor(Date.now() / 1000)
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({
      iss: config.integrationKey,
      sub: config.userId,
      aud: config.oauthHost,
      iat: issuedAt,
      exp: issuedAt + JWT_LIFETIME_SECONDS,
      scope: JWT_SCOPE,
    }),
  ).toString('base64url')
  const signingInput = `${header}.${payload}`
  let signature: Buffer
  try {
    signature = sign('sha256', Buffer.from(signingInput), config.privateKey)
  } catch (error) {
    // The message names the exact setting to fix, never the key itself; the
    // crypto error (no key material) stays attached as the cause.
    throw new Error(
      'DOCUSIGN_PRIVATE_KEY is not a valid PEM RSA private key. Paste the private key from Apps and Keys → your app → Service Integration (line breaks may be written as \\n).',
      { cause: error },
    )
  }
  return `${signingInput}.${signature.toString('base64url')}`
}

/**
 * Exchanges a fresh JWT assertion for an access token.
 *
 * @param config - The JWT Grant configuration.
 * @param cacheKey - The cache key of `config`.
 * @returns The access token and its expiry.
 * @throws {DocuSignApiError} On a non-2xx token response (`consent_required` includes the consent URL).
 */
const requestJwtToken = async (config: JwtConfig, cacheKey: string): Promise<CachedToken> => {
  const response = await fetch(`https://${config.oauthHost}/oauth/token`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: createJwtAssertion(config),
    }).toString(),
  })
  if (!response.ok) {
    const error = await errorFromResponse(response)
    if (error.code === 'consent_required') {
      throw new DocuSignApiError(
        error.status,
        error.body,
        '',
        `DOCUSIGN_USER_ID must grant consent once: open https://${config.oauthHost}/oauth/auth?response_type=code&scope=${encodeURIComponent(JWT_SCOPE)}&client_id=${encodeURIComponent(config.integrationKey)}&redirect_uri=<a redirect URI registered on the app> while signed in as that user, then retry.`,
      )
    }
    throw error
  }
  const parsed = parseJson(await response.text())
  const accessToken =
    isRecord(parsed) && typeof parsed.access_token === 'string' ? parsed.access_token : ''
  if (!accessToken) {
    throw new Error('DocuSign token response did not include an access_token.')
  }
  const expiresIn =
    isRecord(parsed) && typeof parsed.expires_in === 'number' && parsed.expires_in > 0
      ? parsed.expires_in
      : JWT_LIFETIME_SECONDS
  return { cacheKey, accessToken, expiresAt: Date.now() + expiresIn * 1000 }
}

/**
 * Returns a JWT Grant access token, reusing the cached one until five minutes
 * before it expires and sharing one in-flight request between concurrent
 * callers.
 *
 * @param config - The JWT Grant configuration.
 * @returns The access token.
 */
const getJwtAccessToken = async (config: JwtConfig): Promise<string> => {
  const cacheKey = tokenCacheKey(config)
  if (
    cachedToken &&
    cachedToken.cacheKey === cacheKey &&
    Date.now() < cachedToken.expiresAt - TOKEN_REFRESH_MARGIN_MS
  ) {
    return cachedToken.accessToken
  }
  if (!pendingToken || pendingToken.cacheKey !== cacheKey) {
    const promise = requestJwtToken(config, cacheKey).finally(() => {
      if (pendingToken?.promise === promise) pendingToken = undefined
    })
    pendingToken = { cacheKey, promise }
  }
  const token = await pendingToken.promise
  cachedToken = token
  return token.accessToken
}

/**
 * Resolves how to authenticate, reading the environment on every call.
 *
 * @param baseUrl - The resolved REST base URL (selects the OAuth host).
 * @returns A static token, or the JWT Grant configuration.
 * @throws {Error} A tagged `config.notConfigured` error naming the missing key.
 */
const resolveAuth = (
  baseUrl: string,
): { kind: 'static'; accessToken: string } | { kind: 'jwt'; config: JwtConfig } => {
  const accessToken = process.env.DOCUSIGN_ACCESS_TOKEN?.trim()
  if (accessToken) return { kind: 'static', accessToken }

  const integrationKey = process.env.DOCUSIGN_INTEGRATION_KEY?.trim()
  const userId = process.env.DOCUSIGN_USER_ID?.trim()
  const privateKey = process.env.DOCUSIGN_PRIVATE_KEY?.replace(/\\n/g, '\n').trim()
  if (!integrationKey && !userId && !privateKey) {
    throw configNotConfiguredError('DOCUSIGN_ACCESS_TOKEN', 'DocuSign authentication')
  }
  if (!integrationKey) {
    throw configNotConfiguredError('DOCUSIGN_INTEGRATION_KEY', 'DocuSign JWT Grant authentication')
  }
  if (!userId) {
    throw configNotConfiguredError('DOCUSIGN_USER_ID', 'DocuSign JWT Grant authentication')
  }
  if (!privateKey) {
    throw configNotConfiguredError('DOCUSIGN_PRIVATE_KEY', 'DocuSign JWT Grant authentication')
  }
  return {
    kind: 'jwt',
    config: { integrationKey, userId, privateKey, oauthHost: resolveOAuthHost(baseUrl) },
  }
}

/**
 * Reads the class-stable network error code (`ECONNREFUSED`, `ENOTFOUND`, …)
 * from a failed `fetch`, for telemetry.
 *
 * @param error - The thrown value.
 * @returns The code, when present.
 */
const networkErrorCode = (error: unknown): string | undefined => {
  if (!(error instanceof Error) || !isRecord(error.cause)) return undefined
  return typeof error.cause.code === 'string' ? error.cause.code : undefined
}

/**
 * Emits `bond.failure` for a failed DocuSign operation. Never throws.
 *
 * @param operation - What the bond was doing.
 * @param error - The thrown value.
 */
export const trackDocuSignFailure = (operation: string, error: unknown): void => {
  if (error instanceof DocuSignApiError) {
    trackBondFailure({
      bond: BOND_ID,
      operation,
      error: { name: `DocuSignHttp${error.status}` },
      ...(error.code ? { detail: error.code } : {}),
    })
    return
  }
  const code = networkErrorCode(error)
  trackBondFailure({ bond: BOND_ID, operation, error, ...(code ? { detail: code } : {}) })
}

/**
 * Sends one authenticated request to the DocuSign eSignature REST API v2.1
 * under `/v2.1/accounts/{DOCUSIGN_ACCOUNT_ID}`. Configuration is read from the
 * environment on every call (never at import time). A JWT Grant token is
 * cached; when DocuSign answers 401 to a cached JWT token, the token is
 * dropped and the request is retried once with a fresh one.
 *
 * Use it for DocuSign endpoints the core interface does not cover (for
 * example `POST /envelopes/{envelopeId}/views/recipient` for embedded signing).
 *
 * @param options - Method, path, body, `Accept` header and telemetry operation.
 * @returns The 2xx `Response` (read it with `.json()` or `.arrayBuffer()`).
 * @throws {DocuSignApiError} On a non-2xx response.
 * @throws {Error} A tagged `config.notConfigured` error when a required secret is missing.
 */
export const docusignRequest = async (options: DocuSignRequestOptions): Promise<Response> => {
  try {
    const accountId = process.env.DOCUSIGN_ACCOUNT_ID?.trim()
    if (!accountId) {
      throw configNotConfiguredError('DOCUSIGN_ACCOUNT_ID', 'e-signature')
    }
    const baseUrl = resolveBaseUrl()
    const auth = resolveAuth(baseUrl)
    const url = `${baseUrl}/v2.1/accounts/${encodeURIComponent(accountId)}${options.path}`
    const body = options.body === undefined ? undefined : JSON.stringify(options.body)

    const send = (accessToken: string): Promise<Response> =>
      fetch(url, {
        method: options.method,
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: options.accept ?? 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body }),
      })

    let response = await send(
      auth.kind === 'static' ? auth.accessToken : await getJwtAccessToken(auth.config),
    )
    if (response.status === 401 && auth.kind === 'jwt') {
      // A cached token can be revoked before it expires; mint a new one once.
      await response.body?.cancel().catch((_error) => undefined)
      cachedToken = undefined
      response = await send(await getJwtAccessToken(auth.config))
    }
    if (!response.ok) {
      throw await errorFromResponse(response)
    }
    return response
  } catch (error) {
    trackDocuSignFailure(options.operation ?? 'request', error)
    throw error
  }
}
