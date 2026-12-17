/**
 * Admin API access tokens: a static `SHOPIFY_ACCESS_TOKEN`, or a 24-hour
 * token the bond obtains itself with the client credentials grant
 * (`SHOPIFY_CLIENT_ID` + `SHOPIFY_CLIENT_SECRET`) and refreshes before it
 * expires.
 *
 * @see https://shopify.dev/docs/apps/build/authentication-authorization/client-credentials-grant
 *
 * @module
 */

import { createHash } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import type { ShopifyEndpoints } from './config.js'
import { failure, isRecord, ShopifyApiError } from './errors.js'
import { parseJson, send } from './http.js'

/** How long before its expiry a fetched token is replaced, in milliseconds. */
export const SHOPIFY_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000

/** The lifetime assumed when a token response gives none, in seconds. */
const FALLBACK_EXPIRES_IN_S = 60 * 60

/** An access token and where it came from. */
export interface ShopifyAccessToken {
  /** The value sent as `X-Shopify-Access-Token`. */
  token: string
  /** `'static'` for `SHOPIFY_ACCESS_TOKEN`, `'client-credentials'` for a fetched token. */
  source: 'static' | 'client-credentials'
}

/** A fetched token, keyed by the endpoint and credentials it was fetched with. */
interface CachedToken {
  key: string
  token: string
  expiresAt: number
}

let cached: CachedToken | undefined
let pending: { key: string; promise: Promise<string> } | undefined

/**
 * Forgets every fetched token. For tests, and for a process that rotated its
 * client secret and wants the next call to fetch a token at once.
 */
export const resetShopifyTokenCache = (): void => {
  cached = undefined
  pending = undefined
}

/**
 * Forgets a fetched token Shopify rejected, so the next call fetches a new
 * one. A no-op when the cache already holds a different token (another call
 * refreshed it first).
 * @param token - The rejected token.
 */
export const invalidateAccessToken = (token: string): void => {
  if (cached?.token === token) cached = undefined
}

/**
 * Exchanges the client credentials for an access token.
 * @param endpoints - The resolved endpoints.
 * @param clientId - `SHOPIFY_CLIENT_ID`.
 * @param clientSecret - `SHOPIFY_CLIENT_SECRET`.
 * @param operation - The provider operation that needs the token.
 * @returns The token and its expiry time (Unix milliseconds).
 * @throws {ShopifyApiError} When Shopify refuses or the answer has no token.
 */
const fetchToken = async (
  endpoints: ShopifyEndpoints,
  clientId: string,
  clientSecret: string,
  operation: string,
): Promise<{ token: string; expiresAt: number }> => {
  const { response, text } = await send(operation, 'access token', endpoints.tokenUrl, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    }).toString(),
  })
  const parsed = parseJson(text)
  const requestId = response.headers.get('x-request-id') ?? undefined

  if (!response.ok) {
    const code =
      isRecord(parsed) && typeof parsed.error === 'string' && parsed.error
        ? parsed.error
        : undefined
    const description =
      isRecord(parsed) && typeof parsed.error_description === 'string'
        ? parsed.error_description.slice(0, 300)
        : undefined
    throw failure(
      `ShopifyTokenHttp${response.status}`,
      new ShopifyApiError(
        `Shopify access token request failed (${response.status}${code ? ` ${code}` : ''}) ` +
          `during ${operation}${description ? `: ${description}` : ''} — check SHOPIFY_CLIENT_ID / ` +
          'SHOPIFY_CLIENT_SECRET, that the app is installed on the store, and that the app and ' +
          'store belong to the same Shopify organization',
        {
          operation,
          status: response.status,
          code,
          requestId,
          body: parsed ?? (text.slice(0, 500) || undefined),
        },
      ),
    )
  }

  const token = isRecord(parsed) ? parsed.access_token : undefined
  if (typeof token !== 'string' || !token) {
    throw failure(
      'ShopifyInvalidResponse',
      new ShopifyApiError(`Shopify access token response for ${operation} has no access_token`, {
        operation,
        status: response.status,
        requestId,
      }),
    )
  }
  const expiresIn = isRecord(parsed) ? Number(parsed.expires_in) : Number.NaN
  const lifetimeS = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : FALLBACK_EXPIRES_IN_S
  return { token, expiresAt: Date.now() + lifetimeS * 1000 }
}

/**
 * Resolves the access token for one call, reading the environment on each
 * call. `SHOPIFY_ACCESS_TOKEN` wins when set; otherwise the client
 * credentials are exchanged for a token that is cached in memory until five
 * minutes before it expires. Concurrent calls share one token request.
 * @param endpoints - The resolved endpoints.
 * @param operation - The provider operation that needs the token.
 * @returns The token and its source.
 * @throws {Error} A tagged config-missing error when neither credential is configured.
 * @throws {ShopifyApiError} When the token request fails.
 */
export const resolveAccessToken = async (
  endpoints: ShopifyEndpoints,
  operation: string,
): Promise<ShopifyAccessToken> => {
  const staticToken = process.env.SHOPIFY_ACCESS_TOKEN?.trim()
  if (staticToken) return { token: staticToken, source: 'static' }

  const clientId = process.env.SHOPIFY_CLIENT_ID?.trim()
  const clientSecret = process.env.SHOPIFY_CLIENT_SECRET?.trim()
  if (!clientId && !clientSecret) {
    // Name the static token: its description explains both ways to authenticate.
    throw configNotConfiguredError('SHOPIFY_ACCESS_TOKEN', 'Shopify commerce')
  }
  if (!clientId) throw configNotConfiguredError('SHOPIFY_CLIENT_ID', 'Shopify commerce')
  if (!clientSecret) throw configNotConfiguredError('SHOPIFY_CLIENT_SECRET', 'Shopify commerce')

  // The secret is hashed into the key so a rotated secret fetches a new token
  // without the cache holding the secret itself.
  const key = [
    endpoints.tokenUrl,
    clientId,
    createHash('sha256').update(clientSecret).digest('hex'),
  ].join('\n')

  if (cached?.key === key && Date.now() < cached.expiresAt - SHOPIFY_TOKEN_REFRESH_MARGIN_MS) {
    return { token: cached.token, source: 'client-credentials' }
  }
  let request = pending?.key === key ? pending.promise : undefined
  if (!request) {
    const started: Promise<string> = fetchToken(endpoints, clientId, clientSecret, operation).then(
      (fetched) => {
        if (pending?.promise === started) {
          cached = { key, ...fetched }
          pending = undefined
        }
        return fetched.token
      },
      (error: unknown) => {
        if (pending?.promise === started) pending = undefined
        throw error
      },
    )
    pending = { key, promise: started }
    request = started
  }
  return { token: await request, source: 'client-credentials' }
}
