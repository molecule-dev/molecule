/**
 * Service account authentication for Cloud Storage — an RS256 JWT signed with `node:crypto`,
 * exchanged at Google's OAuth2 token endpoint for a bearer token that is cached until shortly
 * before it expires. No Google SDK.
 *
 * @module
 */

import { createHash, createSign } from 'node:crypto'

import { configNotConfiguredError } from '@molecule/api-secrets'

import { apiError, fetchText, GcsApiError, isRecord, parseJson } from './transport.js'
import type { GcsCredentials, GcsServiceAccount } from './types.js'

/** Google's OAuth2 token endpoint, used when the key file names none. */
export const GCS_DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token'

/** The OAuth2 scope requested: read, write and delete objects, nothing on IAM. */
export const GCS_SCOPE = 'https://www.googleapis.com/auth/devstorage.read_write'

/** A cached token is replaced this long before it expires. */
const TOKEN_REFRESH_SKEW_MS = 60_000

/** What `configNotConfiguredError` names as the disabled capability. */
const CAPABILITY = 'Google Cloud Storage uploads'

/**
 * Service account credentials, resolved and normalized.
 */
export interface ResolvedCredentials {
  /** The service account's email. */
  clientEmail: string
  /** The PEM private key, with real newlines. */
  privateKey: string
  /** The OAuth2 token endpoint. */
  tokenUri: string
}

/**
 * Encodes bytes or text as unpadded base64url (RFC 7515).
 * @param input - The bytes, or UTF-8 text.
 * @returns The base64url string.
 */
export const base64UrlEncode = (input: Buffer | string): string =>
  (typeof input === 'string' ? Buffer.from(input, 'utf8') : input).toString('base64url')

/**
 * Turns the literal `\n` escapes an env var often carries back into newlines.
 * @param key - The PEM key as configured.
 * @returns The PEM key with real newlines.
 */
export const normalizePrivateKey = (key: string): string => key.replace(/\\n/g, '\n')

/**
 * Parses a service account key file's JSON.
 *
 * The parser's own message is never passed on: V8 quotes a slice of the input in it, and this
 * input holds the private key, so the message (and any `cause`) would leak it into logs.
 * @param raw - The key file's JSON.
 * @param source - What to name in the error (`GCS_SERVICE_ACCOUNT_JSON` or `serviceAccountJson`).
 * @returns The key file's fields.
 */
export function parseServiceAccountJson(raw: string, source: string): GcsServiceAccount {
  const parsed = parseJson(raw.trim())
  if (!isRecord(parsed)) {
    throw new Error(
      `${source} is not a service account key file's JSON — paste the whole file downloaded from IAM → Service Accounts → Keys (@molecule/api-uploads-gcs).`,
    )
  }
  const text = (name: string): string | undefined => {
    const value = parsed[name]
    return typeof value === 'string' ? value : undefined
  }
  return {
    type: text('type'),
    project_id: text('project_id'),
    client_email: text('client_email'),
    private_key: text('private_key'),
    token_uri: text('token_uri'),
  }
}

/**
 * Resolves the credentials for one request: explicit `credentials`, then `serviceAccountJson`,
 * then the environment (`GCS_SERVICE_ACCOUNT_JSON`, else `GCS_CLIENT_EMAIL` + `GCS_PRIVATE_KEY`),
 * read now — never cached at import time.
 * @param explicit - A store's own credentials, when it has them.
 * @param serviceAccountJson - A store's own key file JSON, when it has one.
 * @returns The resolved credentials.
 * @throws {Error} A `configNotConfiguredError` (503) naming the missing variable.
 */
export function resolveCredentials(
  explicit?: GcsCredentials,
  serviceAccountJson?: string,
): ResolvedCredentials {
  if (explicit) {
    return {
      clientEmail: explicit.clientEmail,
      privateKey: normalizePrivateKey(explicit.privateKey),
      tokenUri: explicit.tokenUri || GCS_DEFAULT_TOKEN_URI,
    }
  }
  const ownJson = serviceAccountJson?.trim() ? serviceAccountJson : undefined
  const envJson = process.env.GCS_SERVICE_ACCOUNT_JSON?.trim()
    ? process.env.GCS_SERVICE_ACCOUNT_JSON
    : undefined
  const keyFile = ownJson
    ? parseServiceAccountJson(ownJson, 'serviceAccountJson')
    : envJson
      ? parseServiceAccountJson(envJson, 'GCS_SERVICE_ACCOUNT_JSON')
      : undefined

  const clientEmail = keyFile?.client_email || process.env.GCS_CLIENT_EMAIL
  const privateKey = keyFile?.private_key || process.env.GCS_PRIVATE_KEY
  if (!clientEmail || !privateKey) {
    // Name the variable the user is closest to completing: the half of a pair, or the JSON.
    const missing = keyFile
      ? 'GCS_SERVICE_ACCOUNT_JSON'
      : process.env.GCS_CLIENT_EMAIL && !privateKey
        ? 'GCS_PRIVATE_KEY'
        : process.env.GCS_PRIVATE_KEY && !clientEmail
          ? 'GCS_CLIENT_EMAIL'
          : 'GCS_SERVICE_ACCOUNT_JSON'
    throw configNotConfiguredError(missing, CAPABILITY)
  }
  return {
    clientEmail,
    privateKey: normalizePrivateKey(privateKey),
    tokenUri: keyFile?.token_uri || GCS_DEFAULT_TOKEN_URI,
  }
}

/**
 * Signs `data` with the service account's RSA key (RSASSA-PKCS1-v1_5 + SHA-256).
 * @param privateKey - The PEM private key.
 * @param data - The bytes to sign.
 * @returns The signature.
 * @throws {Error} When the key is not a readable PEM private key.
 */
export function rsaSha256Sign(privateKey: string, data: string): Buffer {
  try {
    const signer = createSign('RSA-SHA256')
    signer.update(data)
    signer.end()
    return signer.sign(privateKey)
  } catch (error) {
    // OpenSSL's message names the failure, never the key bytes, so it is safe as a cause.
    throw new Error(
      'The Google Cloud service account private key could not be read — set GCS_PRIVATE_KEY (or private_key in GCS_SERVICE_ACCOUNT_JSON) to the PEM key from the key file (@molecule/api-uploads-gcs).',
      { cause: error },
    )
  }
}

/**
 * Builds the RS256-signed JWT assertion Google's token endpoint exchanges for an access token.
 * @param creds - The service account credentials.
 * @param nowSec - Current epoch time in seconds.
 * @returns Compact JWS string (`header.payload.signature`).
 */
export function buildServiceAccountJwt(
  creds: ResolvedCredentials,
  nowSec: number = Math.floor(Date.now() / 1000),
): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = base64UrlEncode(
    JSON.stringify({
      iss: creds.clientEmail,
      sub: creds.clientEmail,
      scope: GCS_SCOPE,
      aud: creds.tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  )
  const unsigned = `${header}.${claims}`
  return `${unsigned}.${base64UrlEncode(rsaSha256Sign(creds.privateKey, unsigned))}`
}

/**
 * A per-store source of bearer tokens.
 */
export interface AccessTokenSource {
  /**
   * Returns a cached token for these credentials, or exchanges a fresh JWT for one. Concurrent
   * calls share one exchange.
   * @param creds - The credentials of this request.
   * @param timeoutMs - The token request's deadline.
   * @returns The bearer token.
   */
  get(creds: ResolvedCredentials, timeoutMs: number): Promise<string>
  /** Drops the cached token (after a 401), so the next call exchanges a fresh one. */
  invalidate(): void
}

/**
 * Identifies one credential set without keeping a second copy of the key around in clear.
 * @param creds - The credentials.
 * @returns A SHA-256 fingerprint of email, token endpoint and key.
 */
const fingerprint = (creds: ResolvedCredentials): string =>
  createHash('sha256')
    .update(`${creds.clientEmail}\0${creds.tokenUri}\0${creds.privateKey}`)
    .digest('hex')

/**
 * Creates a token source. The cache is keyed by the credentials, so rotating the key in the
 * environment takes effect on the next request without a restart.
 * @returns The token source.
 */
export function createAccessTokenSource(): AccessTokenSource {
  let cached: { key: string; token: string; expiresAtMs: number } | undefined
  let inFlight: { key: string; promise: Promise<string> } | undefined

  const exchange = async (creds: ResolvedCredentials, timeoutMs: number): Promise<string> => {
    const { response, text } = await fetchText(
      creds.tokenUri,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: buildServiceAccountJwt(creds),
        }).toString(),
      },
      timeoutMs,
    )
    if (!response.ok) throw apiError(response.status, text)
    const parsed = parseJson(text)
    const token = isRecord(parsed) ? parsed.access_token : undefined
    if (typeof token !== 'string' || !token) {
      throw new GcsApiError(
        response.status,
        { message: 'The token response carried no access_token.' },
        text,
      )
    }
    const expiresIn =
      isRecord(parsed) && typeof parsed.expires_in === 'number' ? parsed.expires_in : 3600
    cached = { key: fingerprint(creds), token, expiresAtMs: Date.now() + expiresIn * 1000 }
    return token
  }

  return {
    async get(creds, timeoutMs) {
      const key = fingerprint(creds)
      if (cached?.key === key && Date.now() < cached.expiresAtMs - TOKEN_REFRESH_SKEW_MS) {
        return cached.token
      }
      if (inFlight?.key === key) return inFlight.promise
      const promise = exchange(creds, timeoutMs)
      inFlight = { key, promise }
      try {
        return await promise
      } finally {
        if (inFlight?.promise === promise) inFlight = undefined
      }
    },
    invalidate() {
      cached = undefined
    },
  }
}
