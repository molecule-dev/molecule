/**
 * OAuth 2.0 access tokens: the client credentials and refresh-token grants
 * against `/services/oauth2/token`, cached in memory per credential set.
 *
 * @module
 */

import { createHash } from 'node:crypto'

import { SALESFORCE_TIMEOUT_MS, type SalesforceCredentials } from './config.js'
import { failure, isRecord, SalesforceApiError } from './errors.js'

/** Seconds before a reported expiry at which a cached token is renewed early. */
const EXPIRY_MARGIN_SECONDS = 60

/** A token ready to send, and whether a 401 may be answered by renewing it. */
export interface SalesforceAccessToken {
  /** The bearer token. */
  token: string
  /** `true` for an exchanged token, which a fresh exchange can replace. */
  renewable: boolean
}

/** The cached exchanged token. */
let cached: { key: string; token: string; expiresAt: number | undefined } | undefined

/** The exchange in flight, shared by concurrent callers with the same credentials. */
let inflight: { key: string; promise: Promise<string> } | undefined

/**
 * Forgets the cached access token, so the next call exchanges the
 * credentials again (e.g. after rotating the connected app's secret).
 */
export const clearSalesforceTokenCache = (): void => {
  cached = undefined
  inflight = undefined
}

/**
 * Derives the cache key of one credential set. Hashed so the cache never
 * holds a second copy of the secrets.
 * @param origin - The token endpoint's origin.
 * @param credentials - The exchange credentials.
 * @returns The key.
 */
const cacheKey = (
  origin: string,
  credentials: Extract<SalesforceCredentials, { kind: 'exchange' }>,
): string =>
  createHash('sha256')
    .update(
      [
        origin,
        credentials.grantType,
        credentials.clientId,
        credentials.clientSecret,
        credentials.refreshToken ?? '',
      ].join('\n'),
    )
    .digest('hex')

/**
 * Reads a non-empty string property.
 * @param body - The parsed body.
 * @param key - The property.
 * @returns The string, or `undefined`.
 */
const stringOf = (body: unknown, key: string): string | undefined => {
  if (!isRecord(body)) return undefined
  const value = body[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Exchanges the credentials for an access token. The response's
 * `instance_url` is ignored on purpose: the token is only ever sent to the
 * configured URL.
 * @param origin - Where the token endpoint lives.
 * @param credentials - The exchange credentials.
 * @param operation - The provider operation that needs the token, for errors.
 * @returns The token and when it expires (`undefined` when Salesforce did not say).
 * @throws {SalesforceApiError} When the exchange is refused, unreachable or unreadable.
 */
const exchange = async (
  origin: string,
  credentials: Extract<SalesforceCredentials, { kind: 'exchange' }>,
  operation: string,
): Promise<{ token: string; expiresAt: number | undefined }> => {
  const form = new URLSearchParams({
    grant_type: credentials.grantType,
    client_id: credentials.clientId,
    client_secret: credentials.clientSecret,
  })
  if (credentials.refreshToken) form.set('refresh_token', credentials.refreshToken)

  let response: Response
  let text: string
  try {
    response = await fetch(`${origin}/services/oauth2/token`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(SALESFORCE_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      timedOut ? 'SalesforceAuthTimeout' : 'SalesforceAuthNetworkError',
      new SalesforceApiError(
        timedOut
          ? `Salesforce token request timed out after ${SALESFORCE_TIMEOUT_MS} ms`
          : 'Salesforce token request failed before a response arrived',
        { operation, cause: error },
      ),
    )
  }

  let body: unknown
  try {
    body = text ? JSON.parse(text) : undefined
  } catch (_error) {
    // Intentional: a non-JSON body is reported below as an unreadable answer.
    body = undefined
  }

  if (!response.ok) {
    const errorCode = stringOf(body, 'error')
    const description = stringOf(body, 'error_description')
    throw failure(
      `SalesforceAuthHttp${response.status}`,
      new SalesforceApiError(
        `Salesforce token request (${credentials.grantType}) failed with ${response.status}` +
          `${errorCode ? ` (${errorCode})` : ''}${description ? `: ${description.slice(0, 300)}` : ''}` +
          ' — check SALESFORCE_CLIENT_ID / SALESFORCE_CLIENT_SECRET' +
          (credentials.grantType === 'refresh_token'
            ? ' / SALESFORCE_REFRESH_TOKEN'
            : ", and that the connected app enables the client credentials flow with a 'Run As' user"),
        {
          operation,
          status: response.status,
          errorCode,
          // Only the documented error fields — never anything else the body echoed.
          body:
            errorCode || description
              ? { error: errorCode, error_description: description }
              : undefined,
        },
      ),
    )
  }

  const token = stringOf(body, 'access_token')
  if (!token) {
    // The body is not attached: it may hold a token-like value.
    throw failure(
      'SalesforceAuthInvalidResponse',
      new SalesforceApiError('Salesforce token response carried no access_token', {
        operation,
        status: response.status,
      }),
    )
  }
  const expiresIn = isRecord(body) ? Number(body.expires_in) : Number.NaN
  const expiresAt =
    Number.isFinite(expiresIn) && expiresIn > 0
      ? Date.now() + Math.max(0, expiresIn - EXPIRY_MARGIN_SECONDS) * 1000
      : undefined
  return { token, expiresAt }
}

/**
 * Returns the access token to send.
 *
 * A static `SALESFORCE_ACCESS_TOKEN` is returned as-is. Exchanged tokens are
 * cached until they expire (when Salesforce reports an expiry) or until a
 * request is answered 401; concurrent callers share one exchange.
 *
 * @param origin - Where the token endpoint lives.
 * @param credentials - The resolved credentials.
 * @param operation - The provider operation that needs the token, for errors.
 * @param rejected - A token Salesforce just answered 401 to: it is never returned again.
 * @returns The token and whether it can be renewed.
 * @throws {SalesforceApiError} When the token exchange fails.
 */
export const accessToken = async (
  origin: string,
  credentials: SalesforceCredentials,
  operation: string,
  rejected?: string,
): Promise<SalesforceAccessToken> => {
  if (credentials.kind === 'static') return { token: credentials.accessToken, renewable: false }

  const key = cacheKey(origin, credentials)
  if (
    cached?.key === key &&
    cached.token !== rejected &&
    (cached.expiresAt === undefined || Date.now() < cached.expiresAt)
  ) {
    return { token: cached.token, renewable: true }
  }
  let pending = inflight?.key === key ? inflight.promise : undefined
  if (!pending) {
    const promise = exchange(origin, credentials, operation).then(
      (result) => {
        cached = { key, ...result }
        return result.token
      },
      (error: unknown) => {
        if (cached?.key === key) cached = undefined
        throw error
      },
    )
    const entry = { key, promise }
    inflight = entry
    // Settle-only cleanup; the rejection itself is delivered to every awaiting caller.
    promise.then(
      () => {
        if (inflight === entry) inflight = undefined
      },
      (_error: unknown) => {
        if (inflight === entry) inflight = undefined
      },
    )
    pending = promise
  }
  return { token: await pending, renewable: true }
}
