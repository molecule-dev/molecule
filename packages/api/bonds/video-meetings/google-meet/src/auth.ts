/**
 * Google access tokens for the Calendar API: a caller-supplied token, an RS256
 * service-account JWT-bearer grant (`node:crypto`, no SDK), or an OAuth refresh-token
 * grant. Exchanged tokens are cached until 60 seconds before expiry, and concurrent
 * requests share one in-flight exchange.
 *
 * Credentials are resolved from config and `process.env` on EVERY call — never at import
 * time — so secrets that land in the environment after startup are picked up, and a
 * rotated credential invalidates the cache.
 *
 * Internal module — not re-exported from the package barrel.
 *
 * @module
 */

import { createHash, createSign } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so
// configNotConfiguredError below can quote their setup instructions.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import { GOOGLE_MEET_CALENDAR_SCOPE, GOOGLE_MEET_DEFAULT_TOKEN_URL } from './constants.js'
import { isRecord, sendVendorRequest, stringField } from './http.js'
import type {
  GoogleMeetAccessToken,
  GoogleMeetVideoMeetingsConfig,
  GoogleServiceAccountKey,
} from './types.js'

/** A cached token is refreshed this long before Google's reported expiry. */
const TOKEN_REFRESH_SKEW_MS = 60_000

/** Lifetime assumed when the token response omits `expires_in`. */
const DEFAULT_TOKEN_LIFETIME_SEC = 3600

/** Lifetime of the signed JWT assertion (Google's maximum). */
const JWT_LIFETIME_SEC = 3600

/** The OAuth grant type for a service-account JWT assertion. */
const JWT_BEARER_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer'

/** What the capability is called in "not configured" errors. */
const CAPABILITY = 'Google Meet scheduling'

/** Service-account credentials, ready to sign. */
interface ServiceAccountCredentials {
  kind: 'serviceAccount'
  key: GoogleServiceAccountKey
  subject: string | undefined
  tokenUrl: string
  cacheKey: string
}

/** OAuth refresh-token credentials. */
interface RefreshTokenCredentials {
  kind: 'refreshToken'
  clientId: string
  clientSecret: string
  refreshToken: string
  tokenUrl: string
  cacheKey: string
}

/** Resolved credentials for one call. */
type Credentials =
  | { kind: 'static'; token: GoogleMeetAccessToken }
  | ServiceAccountCredentials
  | RefreshTokenCredentials

/** A parsed token response. */
interface TokenGrant {
  accessToken: string
  expiresInSec: number
}

/**
 * Hashes the identity of a credential set, so the cache is keyed without holding secrets
 * in yet another string.
 * @param parts - The values that identify the credentials.
 * @returns A hex digest.
 */
const cacheKeyOf = (...parts: string[]): string =>
  createHash('sha256').update(parts.join('\u0000')).digest('hex')

/**
 * Parses and validates a service account key.
 * @param raw - The raw JSON string or parsed key.
 * @param origin - Where the key came from, for error messages.
 * @returns The validated key with a real-newline PEM.
 * @throws {Error} When the JSON is malformed or lacks `client_email` / `private_key`.
 */
function parseServiceAccount(
  raw: string | GoogleServiceAccountKey,
  origin: string,
): GoogleServiceAccountKey {
  let value: unknown = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw)
    } catch (_error) {
      // Intentional: JSON.parse messages quote part of the input — here a private key — so
      // only the origin is reported, and the parse error is not attached as a cause.
      value = undefined
    }
  }
  if (!isRecord(value)) {
    throw new Error(
      `${origin} is not a service account key JSON object. Paste the whole key file from IAM & Admin → Service Accounts → Keys → Add key → JSON.`,
    )
  }
  const clientEmail = stringField(value.client_email)
  const privateKey = stringField(value.private_key)
  if (!clientEmail || !privateKey) {
    throw new Error(
      `${origin} is missing "${clientEmail ? 'private_key' : 'client_email'}". Use a service account key file (type "service_account").`,
    )
  }
  return {
    type: stringField(value.type),
    project_id: stringField(value.project_id),
    private_key_id: stringField(value.private_key_id),
    private_key: privateKey.replace(/\\n/g, '\n'),
    client_email: clientEmail,
    token_uri: stringField(value.token_uri),
  }
}

/**
 * Builds service-account credentials.
 * @param config - Provider configuration.
 * @param key - The validated key.
 * @returns The credentials.
 */
function serviceAccountCredentials(
  config: GoogleMeetVideoMeetingsConfig,
  key: GoogleServiceAccountKey,
): ServiceAccountCredentials {
  const subject = config.impersonateEmail || process.env.GOOGLE_MEET_IMPERSONATE_EMAIL || undefined
  const tokenUrl = config.tokenUrl || key.token_uri || GOOGLE_MEET_DEFAULT_TOKEN_URL
  return {
    kind: 'serviceAccount',
    key,
    subject,
    tokenUrl,
    cacheKey: cacheKeyOf('sa', key.client_email, key.private_key, subject ?? '', tokenUrl),
  }
}

/**
 * Resolves the credentials for one call, in the documented precedence order.
 * @param config - Provider configuration.
 * @returns The credentials.
 * @throws {Error} `configNotConfiguredError` naming the first missing OAuth key when no
 *   credential mode is configured.
 */
function resolveCredentials(config: GoogleMeetVideoMeetingsConfig): Credentials {
  if (config.accessToken !== undefined) return { kind: 'static', token: config.accessToken }
  if (config.serviceAccountJson) {
    return serviceAccountCredentials(
      config,
      parseServiceAccount(config.serviceAccountJson, 'config.serviceAccountJson'),
    )
  }
  if (!config.refreshToken) {
    const envJson = process.env.GOOGLE_MEET_SERVICE_ACCOUNT_JSON
    if (envJson) {
      return serviceAccountCredentials(
        config,
        parseServiceAccount(envJson, 'GOOGLE_MEET_SERVICE_ACCOUNT_JSON'),
      )
    }
  }

  const clientId = config.clientId || process.env.GOOGLE_MEET_CLIENT_ID
  const clientSecret = config.clientSecret || process.env.GOOGLE_MEET_CLIENT_SECRET
  const refreshToken = config.refreshToken || process.env.GOOGLE_MEET_REFRESH_TOKEN
  // Tagged config-missing errors → a clean 503 + 'config.notConfigured' instead of an
  // opaque Google 401 from an unauthenticated request.
  if (!clientId) throw configNotConfiguredError('GOOGLE_MEET_CLIENT_ID', CAPABILITY)
  if (!clientSecret) throw configNotConfiguredError('GOOGLE_MEET_CLIENT_SECRET', CAPABILITY)
  if (!refreshToken) throw configNotConfiguredError('GOOGLE_MEET_REFRESH_TOKEN', CAPABILITY)
  const tokenUrl = config.tokenUrl || GOOGLE_MEET_DEFAULT_TOKEN_URL
  return {
    kind: 'refreshToken',
    clientId,
    clientSecret,
    refreshToken,
    tokenUrl,
    cacheKey: cacheKeyOf('rt', clientId, clientSecret, refreshToken, tokenUrl),
  }
}

/**
 * Encodes a value as unpadded base64url.
 * @param value - UTF-8 text or bytes.
 * @returns The base64url string.
 */
const base64Url = (value: string | Buffer): string =>
  (typeof value === 'string' ? Buffer.from(value, 'utf8') : value).toString('base64url')

/**
 * Signs the RS256 JWT assertion for Google's JWT-bearer grant.
 * @param credentials - Service-account credentials.
 * @param nowSec - Current epoch seconds.
 * @returns The compact JWS (`header.claims.signature`).
 * @throws {Error} When the private key cannot sign (not an RSA PEM key).
 */
function buildServiceAccountJwt(credentials: ServiceAccountCredentials, nowSec: number): string {
  const { key, subject, tokenUrl } = credentials
  const header = {
    alg: 'RS256',
    typ: 'JWT',
    ...(key.private_key_id ? { kid: key.private_key_id } : {}),
  }
  const claims = {
    iss: key.client_email,
    scope: GOOGLE_MEET_CALENDAR_SCOPE,
    aud: tokenUrl,
    iat: nowSec,
    exp: nowSec + JWT_LIFETIME_SEC,
    ...(subject ? { sub: subject } : {}),
  }
  const unsigned = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`
  let signature: Buffer
  try {
    signature = createSign('RSA-SHA256').update(unsigned).sign(key.private_key)
  } catch (error) {
    throw new Error(
      'The Google service account private_key could not sign the token request. Use the unmodified "private_key" PEM from the key file.',
      { cause: error },
    )
  }
  return `${unsigned}.${base64Url(signature)}`
}

/**
 * Narrows a token endpoint response.
 * @param data - The parsed response body.
 * @returns The grant, or `undefined` when no access token came back.
 */
const parseTokenGrant = (data: unknown): TokenGrant | undefined => {
  if (!isRecord(data)) return undefined
  const accessToken = stringField(data.access_token)
  if (!accessToken) return undefined
  const expiresIn = data.expires_in
  return {
    accessToken,
    expiresInSec:
      typeof expiresIn === 'number' && expiresIn > 0 ? expiresIn : DEFAULT_TOKEN_LIFETIME_SEC,
  }
}

/**
 * Resolves a caller-supplied access token.
 * @param token - The token or resolver.
 * @returns The token.
 * @throws {TypeError} When the token is empty.
 */
async function resolveStaticToken(token: GoogleMeetAccessToken): Promise<string> {
  const value = typeof token === 'string' ? token : await token()
  if (!value) {
    throw new TypeError(
      `config.accessToken resolved to an empty value. Return a Google OAuth access token with the ${GOOGLE_MEET_CALENDAR_SCOPE} scope.`,
    )
  }
  return value
}

/** Supplies bearer tokens for Calendar API requests. */
export interface TokenSource {
  /**
   * Returns a valid access token, exchanging credentials when the cache is empty, stale or
   * belongs to other credentials.
   * @returns The bearer token.
   */
  getAccessToken(): Promise<string>

  /** Drops the cached token (after a 401) so the next call exchanges a fresh one. */
  invalidate(): void
}

/** Inputs of {@link createTokenSource}. */
export interface TokenSourceOptions {
  /** Provider configuration (credentials fall back to `process.env` per call). */
  config: GoogleMeetVideoMeetingsConfig
  /** Returns the `fetch` to use for the token request. */
  fetchImpl: () => typeof fetch
  /** Clock returning epoch milliseconds. */
  now: () => number
}

/**
 * Creates the token source for one provider instance.
 * @param options - Configuration, `fetch` lookup and clock.
 * @returns The token source.
 */
export function createTokenSource(options: TokenSourceOptions): TokenSource {
  const { config, fetchImpl, now } = options
  let cache: { key: string; accessToken: string; expiresAtMs: number } | undefined
  let inFlight: { key: string; promise: Promise<string> } | undefined

  /**
   * Exchanges credentials for an access token and caches it.
   * @param credentials - Service-account or refresh-token credentials.
   * @returns The new access token.
   */
  async function exchange(
    credentials: ServiceAccountCredentials | RefreshTokenCredentials,
  ): Promise<string> {
    const form =
      credentials.kind === 'serviceAccount'
        ? new URLSearchParams({
            grant_type: JWT_BEARER_GRANT,
            assertion: buildServiceAccountJwt(credentials, Math.floor(now() / 1000)),
          })
        : new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: credentials.clientId,
            client_secret: credentials.clientSecret,
            refresh_token: credentials.refreshToken,
          })
    const grant = await sendVendorRequest({
      source: 'oauth',
      operation: 'authenticate',
      url: credentials.tokenUrl,
      init: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: form.toString(),
      },
      fetchImpl: fetchImpl(),
      parse: parseTokenGrant,
    })
    cache = {
      key: credentials.cacheKey,
      accessToken: grant.accessToken,
      expiresAtMs: now() + grant.expiresInSec * 1000,
    }
    return grant.accessToken
  }

  return {
    async getAccessToken(): Promise<string> {
      const credentials = resolveCredentials(config)
      if (credentials.kind === 'static') return resolveStaticToken(credentials.token)

      const key = credentials.cacheKey
      if (cache && cache.key === key && now() < cache.expiresAtMs - TOKEN_REFRESH_SKEW_MS) {
        return cache.accessToken
      }
      if (inFlight && inFlight.key === key) return inFlight.promise

      const entry = { key, promise: exchange(credentials) }
      inFlight = entry
      try {
        return await entry.promise
      } finally {
        if (inFlight === entry) inFlight = undefined
      }
    },

    invalidate(): void {
      cache = undefined
    },
  }
}
