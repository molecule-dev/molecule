/**
 * Google OAuth access tokens for the Sheets API: a service account key
 * (signed RS256 JWT exchanged at Google's token endpoint), an OAuth refresh
 * token, or a caller-supplied access token. Minted tokens are cached in
 * memory per credential until shortly before they expire.
 *
 * Verified on Google's own pages, 2026-12-17:
 * - Service account flow: RS256 JWT `{ iss, scope, aud, exp, iat }` with
 *   `aud = https://oauth2.googleapis.com/token`, `exp` at most one hour after
 *   `iat`, POSTed form-encoded with
 *   `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=…` —
 *   https://developers.google.com/identity/protocols/oauth2/service-account
 * - Refresh flow: `grant_type=refresh_token&client_id&client_secret&refresh_token` —
 *   https://developers.google.com/identity/protocols/oauth2/web-server#offline
 * - Scope `https://www.googleapis.com/auth/spreadsheets` —
 *   https://developers.google.com/workspace/sheets/api/scopes
 *
 * @module
 */

import { createHash, createPrivateKey, type KeyObject, sign } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions before any
// config-missing error looks them up.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import { failure, GoogleSheetsApiError, isRecord, parseJson, send, stringOf } from './http.js'
import type { GoogleSheetsOAuthCredentials, GoogleSheetsProviderOptions } from './types.js'

/** Google's OAuth 2.0 token endpoint (also the service account JWT's `aud`). */
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'

/** The OAuth scope requested for service account tokens: read and write spreadsheets. */
export const GOOGLE_SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets'

/** A cached token is replaced once it is this close to expiring, in milliseconds. */
export const TOKEN_EXPIRY_SKEW_MS = 60_000

/** Lifetime of a signed service account JWT (Google's maximum), in seconds. */
const JWT_LIFETIME_SECONDS = 3600

/** Lifetime assumed when the token endpoint omits `expires_in`, in seconds (under Google's one hour). */
const DEFAULT_TOKEN_LIFETIME_SECONDS = 3300

/** The capability named in config-missing errors. */
const CAPABILITY = 'Spreadsheets'

/** The parsed parts of a service account key file this bond uses. */
export interface ServiceAccountKey {
  /** The service account's email (`client_email`), the JWT issuer. */
  clientEmail: string
  /** The RSA private key (`private_key`). */
  privateKey: KeyObject
  /** The key id (`private_key_id`), sent as the JWT `kid` when present. */
  privateKeyId?: string
}

/** A bearer token for one Sheets API call. */
export interface AccessToken {
  /** The bearer token. */
  token: string
  /** Whether a fresh token can be minted when Google rejects this one (`false` for a caller-supplied token). */
  refreshable: boolean
}

/** Supplies bearer tokens for Sheets API calls. */
export interface AccessTokenSource {
  /**
   * Returns a current bearer token.
   * @param operation - The provider operation needing it, for errors and telemetry.
   * @param rejectedToken - A token Google just answered 401 to; a cached copy of it is dropped and a new one minted.
   */
  getToken(operation: string, rejectedToken?: string): Promise<AccessToken>
}

/** A credential resolved for one call. */
type Credential =
  | { kind: 'static'; get: () => Promise<string> }
  | { kind: 'serviceAccount'; cacheKey: string; raw: string; source: string }
  | { kind: 'refreshToken'; cacheKey: string; oauth: GoogleSheetsOAuthCredentials }

/** A minted token and when it stops being valid (epoch milliseconds). */
interface CachedToken {
  token: string
  expiresAt: number
}

const tokenCache = new Map<string, CachedToken>()
const pendingTokens = new Map<string, Promise<string>>()
let cacheGeneration = 0

/**
 * Forgets every cached access token, so the next call mints a fresh one
 * (e.g. after revoking a key). Tokens are otherwise replaced automatically
 * before they expire.
 */
export function clearAccessTokenCache(): void {
  tokenCache.clear()
  pendingTokens.clear()
  cacheGeneration += 1
}

/**
 * Hashes credential material into a cache key, so the cache never holds a
 * secret as a key and a rotated credential gets its own entry.
 * @param material - The credential material.
 * @returns The hex SHA-256 digest.
 */
const sha256 = (material: string): string => createHash('sha256').update(material).digest('hex')

/**
 * Base64url-encodes text or bytes.
 * @param input - What to encode.
 * @returns The unpadded base64url text.
 */
const base64Url = (input: string | Buffer): string => Buffer.from(input).toString('base64url')

/**
 * Reads key file JSON given raw or base64-encoded.
 * @param raw - The key file contents, or their base64.
 * @returns The parsed value, or `undefined` when it is neither.
 */
const decodeKeyJson = (raw: string): unknown => {
  const trimmed = raw.trim()
  if (trimmed.startsWith('{')) return parseJson(trimmed)
  return parseJson(Buffer.from(trimmed, 'base64').toString('utf8').trim())
}

/**
 * Loads a PEM private key, tolerating `\n` escapes left in by env files.
 * @param pem - The PEM text.
 * @returns The key, or `undefined` when it is not a PEM private key.
 */
const loadPrivateKey = (pem: string): KeyObject | undefined => {
  try {
    return createPrivateKey(pem.replace(/\\n/g, '\n'))
  } catch (_error) {
    // Intentional: the caller throws its own message; key parser errors can
    // quote key material, so they are never attached or logged.
    return undefined
  }
}

/**
 * Parses and checks a service account key file. Error messages name the
 * problem and the fix but never quote the key.
 * @param raw - The key file JSON, raw or base64.
 * @param source - Where it came from, for messages (e.g. `GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON`).
 * @returns The key.
 * @throws {Error} When it is not a service account key with a usable RSA private key.
 */
export function parseServiceAccountJson(raw: string, source: string): ServiceAccountKey {
  const parsed = decodeKeyJson(raw)
  if (!isRecord(parsed)) {
    throw new Error(
      `${source} is not service account key JSON: paste the whole key file (raw JSON or base64) from Google Cloud console → IAM & Admin → Service Accounts → Keys.`,
    )
  }
  if (isRecord(parsed.installed) || isRecord(parsed.web)) {
    throw new Error(
      `${source} holds an OAuth client file, not a service account key: create a service account key, or put that client's id and secret in GOOGLE_SHEETS_CLIENT_ID / GOOGLE_SHEETS_CLIENT_SECRET with a GOOGLE_SHEETS_REFRESH_TOKEN.`,
    )
  }
  if (parsed.type !== undefined && parsed.type !== 'service_account') {
    throw new Error(
      `${source} is not a service account key (its "type" is not "service_account"): create a JSON key under Google Cloud console → IAM & Admin → Service Accounts → Keys.`,
    )
  }
  const clientEmail = stringOf(parsed, 'client_email')
  const pem = stringOf(parsed, 'private_key')
  if (!clientEmail || !clientEmail.includes('@') || !pem) {
    throw new Error(
      `${source} is missing client_email or private_key: paste the whole key file, not just part of it.`,
    )
  }
  const privateKey = loadPrivateKey(pem)
  if (!privateKey || privateKey.asymmetricKeyType !== 'rsa') {
    throw new Error(
      `${source} private_key is not an RSA PEM private key: paste the key file exactly as downloaded (PKCS#8 PEM format).`,
    )
  }
  const privateKeyId = stringOf(parsed, 'private_key_id')
  return { clientEmail, privateKey, ...(privateKeyId ? { privateKeyId } : {}) }
}

/**
 * Signs the RS256 JWT a service account exchanges for an access token.
 * @param key - The service account key.
 * @param nowSeconds - The issue time in epoch seconds (defaults to now).
 * @returns The compact JWT.
 */
export function signServiceAccountJwt(
  key: ServiceAccountKey,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const header = {
    alg: 'RS256',
    typ: 'JWT',
    ...(key.privateKeyId ? { kid: key.privateKeyId } : {}),
  }
  const claims = {
    iss: key.clientEmail,
    scope: GOOGLE_SHEETS_SCOPE,
    aud: GOOGLE_TOKEN_URL,
    iat: nowSeconds,
    exp: nowSeconds + JWT_LIFETIME_SECONDS,
  }
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`
  const signature = sign('sha256', Buffer.from(signingInput), key.privateKey)
  return `${signingInput}.${base64Url(signature)}`
}

/**
 * Reads a caller-supplied access token and checks it can go in a header.
 * @param accessToken - The token or the function returning it.
 * @returns The token.
 * @throws {TypeError} When it is not a non-empty, printable ASCII string.
 */
const readStaticToken = async (
  accessToken: NonNullable<GoogleSheetsProviderOptions['accessToken']>,
): Promise<string> => {
  const value = typeof accessToken === 'function' ? await accessToken() : accessToken
  if (typeof value !== 'string' || !/^[!-~]+$/.test(value)) {
    throw new TypeError(
      'Google Sheets accessToken must be (or return) a non-empty OAuth access token string',
    )
  }
  return value
}

/**
 * Picks the credential for one call. Options win over the environment, which
 * is read here — on each call, never at import time.
 * @param options - The provider options.
 * @returns The credential.
 * @throws {Error} A tagged config-missing error naming the key to set when no credential is configured.
 */
const resolveCredential = (options: GoogleSheetsProviderOptions): Credential => {
  const { accessToken } = options
  if (accessToken !== undefined) return { kind: 'static', get: () => readStaticToken(accessToken) }

  if (options.serviceAccountJson) {
    return {
      kind: 'serviceAccount',
      cacheKey: `sa:${sha256(options.serviceAccountJson)}`,
      raw: options.serviceAccountJson,
      source: 'The serviceAccountJson option',
    }
  }
  if (options.oauth) {
    const { clientId, clientSecret, refreshToken } = options.oauth
    return {
      kind: 'refreshToken',
      cacheKey: `rt:${sha256(JSON.stringify([clientId, clientSecret, refreshToken]))}`,
      oauth: options.oauth,
    }
  }

  const serviceAccountJson = process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON
  if (serviceAccountJson) {
    return {
      kind: 'serviceAccount',
      cacheKey: `sa:${sha256(serviceAccountJson)}`,
      raw: serviceAccountJson,
      source: 'GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON',
    }
  }

  const oauthEnv: [key: string, value: string | undefined][] = [
    ['GOOGLE_SHEETS_CLIENT_ID', process.env.GOOGLE_SHEETS_CLIENT_ID],
    ['GOOGLE_SHEETS_CLIENT_SECRET', process.env.GOOGLE_SHEETS_CLIENT_SECRET],
    ['GOOGLE_SHEETS_REFRESH_TOKEN', process.env.GOOGLE_SHEETS_REFRESH_TOKEN],
  ]
  if (oauthEnv.some(([, value]) => value)) {
    const missing = oauthEnv.find(([, value]) => !value)
    // Tagged config-missing error → clean 503 + 'config.notConfigured'.
    if (missing) throw configNotConfiguredError(missing[0], CAPABILITY)
    const [clientId, clientSecret, refreshToken] = oauthEnv.map(([, value]) => value as string)
    return {
      kind: 'refreshToken',
      cacheKey: `rt:${sha256(JSON.stringify([clientId, clientSecret, refreshToken]))}`,
      oauth: { clientId, clientSecret, refreshToken },
    }
  }

  throw configNotConfiguredError('GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON', CAPABILITY)
}

/**
 * The fix to suggest for an OAuth token endpoint error.
 * @param code - The OAuth `error` code.
 * @param kind - Which credential failed.
 * @returns A sentence, or `''` when there is nothing specific to say.
 */
const tokenHint = (code: string | undefined, kind: 'serviceAccount' | 'refreshToken'): string => {
  if (code === 'invalid_grant') {
    return kind === 'serviceAccount'
      ? ' Check that this key still exists on the service account (it may have been deleted or rotated) and that the server clock is correct.'
      : ' The refresh token was revoked or has expired: ask the user to grant access again for a new one.'
  }
  if (code === 'invalid_client' || code === 'unauthorized_client') {
    return kind === 'serviceAccount'
      ? ' The service account or its key was disabled or deleted.'
      : ' Check GOOGLE_SHEETS_CLIENT_ID and GOOGLE_SHEETS_CLIENT_SECRET belong to the client that issued the refresh token.'
  }
  return ''
}

/**
 * Exchanges a credential for a fresh access token and caches it.
 * @param credential - A service account or refresh-token credential.
 * @param operation - The provider operation needing the token.
 * @returns The access token.
 * @throws {Error} When the service account key is unusable.
 * @throws {GoogleSheetsApiError} When the token endpoint refuses or gives no usable answer.
 */
const mintToken = async (
  credential: Exclude<Credential, { kind: 'static' }>,
  operation: string,
): Promise<string> => {
  const generation = cacheGeneration
  const form: Record<string, string> =
    credential.kind === 'serviceAccount'
      ? {
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: signServiceAccountJwt(
            parseServiceAccountJson(credential.raw, credential.source),
          ),
        }
      : {
          grant_type: 'refresh_token',
          client_id: credential.oauth.clientId,
          client_secret: credential.oauth.clientSecret,
          refresh_token: credential.oauth.refreshToken,
        }

  const result = await send(
    GOOGLE_TOKEN_URL,
    {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(form).toString(),
    },
    operation,
    'token',
  )

  if (!result.ok) {
    const code = stringOf(result.body, 'error')
    const description = stringOf(result.body, 'error_description')
    throw failure(
      `GoogleSheetsTokenHttp${result.status}`,
      new GoogleSheetsApiError(
        `Google OAuth token request failed with ${result.status}${code ? ` (${code})` : ''} ` +
          `during ${operation}${description ? `: ${description.slice(0, 300)}` : ''}.` +
          tokenHint(code, credential.kind),
        {
          operation,
          status: result.status,
          code,
          body: result.body ?? (result.text.slice(0, 500) || undefined),
        },
      ),
    )
  }

  const token = stringOf(result.body, 'access_token')
  if (!token) {
    // The body is not attached: a malformed success response may still hold credentials.
    throw failure(
      'GoogleSheetsTokenInvalidResponse',
      new GoogleSheetsApiError(
        `Google OAuth token response during ${operation} has no access_token`,
        { operation, status: result.status },
      ),
    )
  }
  const expiresIn =
    isRecord(result.body) &&
    typeof result.body.expires_in === 'number' &&
    result.body.expires_in > 0
      ? result.body.expires_in
      : DEFAULT_TOKEN_LIFETIME_SECONDS

  if (generation === cacheGeneration) {
    const now = Date.now()
    for (const [key, entry] of tokenCache) {
      if (entry.expiresAt <= now) tokenCache.delete(key)
    }
    tokenCache.set(credential.cacheKey, { token, expiresAt: now + expiresIn * 1000 })
  }
  return token
}

/**
 * Creates the token source for one provider. Credentials are resolved on
 * each call; concurrent calls share one token request per credential.
 * @param options - The provider options.
 * @returns The token source.
 */
export const createTokenSource = (options: GoogleSheetsProviderOptions): AccessTokenSource => ({
  async getToken(operation: string, rejectedToken?: string): Promise<AccessToken> {
    const credential = resolveCredential(options)
    if (credential.kind === 'static') return { token: await credential.get(), refreshable: false }

    const { cacheKey } = credential
    const cached = tokenCache.get(cacheKey)
    if (cached && rejectedToken !== undefined && cached.token === rejectedToken) {
      tokenCache.delete(cacheKey)
    } else if (cached && cached.expiresAt - TOKEN_EXPIRY_SKEW_MS > Date.now()) {
      return { token: cached.token, refreshable: true }
    }

    let request = pendingTokens.get(cacheKey)
    if (!request) {
      const minting: Promise<string> = mintToken(credential, operation).finally(() => {
        if (pendingTokens.get(cacheKey) === minting) pendingTokens.delete(cacheKey)
      })
      pendingTokens.set(cacheKey, minting)
      request = minting
    }
    return { token: await request, refreshable: true }
  },
})
