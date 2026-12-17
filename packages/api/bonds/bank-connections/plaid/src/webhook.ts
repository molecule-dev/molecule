/**
 * Plaid webhook verification — checks the ES256-signed JWT Plaid sends in the
 * `Plaid-Verification` header against the raw request body.
 *
 * @remarks
 * Uses ONLY Node's built-in `node:crypto` (no JWT library): `createPublicKey`
 * imports Plaid's JWK, `verify` (with `dsaEncoding: 'ieee-p1363'`, the raw
 * R‖S format JWS ES256 signatures use) checks the signature, and
 * `timingSafeEqual` compares the body hash.
 *
 * @see https://plaid.com/docs/api/webhooks/webhook-verification/
 *
 * @module
 */

import { createHash, createPublicKey, type KeyObject, timingSafeEqual, verify } from 'node:crypto'

import { invalidResponse, isRecord, plaidRequest, resolveBaseUrl, stringOf } from './client.js'
import type {
  PlaidWebhookBody,
  PlaidWebhookKeyFetcher,
  PlaidWebhookVerificationFailure,
  PlaidWebhookVerificationKey,
} from './types.js'

/** The request header Plaid puts the signed JWT in (lower-case, as Node exposes it). */
export const PLAID_VERIFICATION_HEADER = 'plaid-verification'

/** The oldest a webhook's `iat` may be, in seconds (Plaid's 5-minute replay window). */
export const PLAID_WEBHOOK_MAX_AGE_SECONDS = 300

/** How far in the future a webhook's `iat` may be, in seconds, to absorb clock skew. */
export const PLAID_WEBHOOK_CLOCK_SKEW_SECONDS = 60

/** How long a fetched verification key is reused before it is fetched again, in milliseconds. */
export const PLAID_WEBHOOK_KEY_CACHE_TTL_MS = 60 * 60 * 1000

/** The longest `Plaid-Verification` header accepted, in characters. */
const MAX_JWT_LENGTH = 8192

/** The longest `kid` accepted, in characters. */
const MAX_KID_LENGTH = 256

/** One base64url segment of a compact JWT. */
const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/

/** A lower- or upper-case hex SHA-256 digest. */
const SHA256_HEX = /^[0-9a-fA-F]{64}$/

/**
 * A Plaid webhook failed verification: the `Plaid-Verification` JWT is
 * missing, malformed, signed with the wrong algorithm or key, too old, or
 * does not match the body. Treat the request as forged and answer 401;
 * `reason` says which check failed (for logs only).
 */
export class PlaidWebhookVerificationError extends Error {
  /** Which check failed. */
  readonly reason: PlaidWebhookVerificationFailure

  /**
   * Builds the error for a webhook that failed verification.
   * @param reason - Which check failed.
   * @param message - What went wrong and, where it helps, how to fix it.
   * @param cause - The underlying error, when one was thrown.
   */
  constructor(reason: PlaidWebhookVerificationFailure, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'PlaidWebhookVerificationError'
    this.reason = reason
  }
}

/**
 * Decodes one base64url JWT segment as a JSON object.
 * @param segment - The base64url segment.
 * @returns The parsed object, or `undefined` when it is not a JSON object.
 */
const decodeSegment = (segment: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
    return isRecord(parsed) ? parsed : undefined
  } catch (_error) {
    // Intentional: the caller reports any undecodable segment as a malformed JWT.
    return undefined
  }
}

/**
 * Picks the single JWT value from a header that Node may hand over as a
 * string, an array, or nothing.
 * @param header - The `Plaid-Verification` header value.
 * @returns The JWT string.
 * @throws {PlaidWebhookVerificationError} When the header is missing, empty or repeated.
 */
const jwtFromHeader = (header: string | readonly string[] | null | undefined): string => {
  const value = typeof header === 'string' ? header : header?.length === 1 ? header[0] : undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PlaidWebhookVerificationError(
      'missing-header',
      'The Plaid-Verification header is missing or repeated — the request did not come from Plaid.',
    )
  }
  return value.trim()
}

/**
 * Imports a verification key after checking it is a current EC P-256 signing key.
 * @param key - The key the fetcher returned.
 * @param kid - The `kid` the JWT header names.
 * @returns The public key.
 * @throws {PlaidWebhookVerificationError} When the key is retired or not an ES256 key.
 */
const importVerificationKey = (key: PlaidWebhookVerificationKey, kid: string): KeyObject => {
  if (!isRecord(key)) {
    throw new PlaidWebhookVerificationError('invalid-key', 'The verification key is not an object.')
  }
  if (key.expired_at !== null && key.expired_at !== undefined) {
    throw new PlaidWebhookVerificationError(
      'expired-key',
      'The webhook is signed with a verification key Plaid has retired.',
    )
  }
  const shapeOk =
    key.kty === 'EC' &&
    key.crv === 'P-256' &&
    (key.alg === undefined || key.alg === 'ES256') &&
    (key.use === undefined || key.use === 'sig') &&
    (key.kid === undefined || key.kid === kid) &&
    typeof key.x === 'string' &&
    BASE64URL_SEGMENT.test(key.x) &&
    typeof key.y === 'string' &&
    BASE64URL_SEGMENT.test(key.y)
  if (!shapeOk) {
    throw new PlaidWebhookVerificationError(
      'invalid-key',
      'The verification key is not an EC P-256 ES256 signing key for this kid.',
    )
  }
  try {
    return createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: key.x, y: key.y },
      format: 'jwk',
    })
  } catch (error) {
    throw new PlaidWebhookVerificationError(
      'invalid-key',
      'The verification key is not a valid P-256 public key.',
      error,
    )
  }
}

/**
 * Fetches the verification key for a `kid` from Plaid
 * (`POST /webhook_verification_key/get`), without caching.
 *
 * @param keyId - The `kid` from the webhook JWT's header.
 * @returns The key Plaid returned.
 * @throws {Error} A tagged config error when the Plaid credentials are missing.
 * @throws {PlaidApiError} When Plaid rejects the request (e.g. an unknown
 *   `kid`), is unreachable, or returns no key.
 */
export async function fetchPlaidWebhookVerificationKey(
  keyId: string,
): Promise<PlaidWebhookVerificationKey> {
  const body = await plaidRequest({
    operation: 'webhookVerificationKeyGet',
    path: '/webhook_verification_key/get',
    body: { key_id: keyId },
  })
  const key = body.key
  const requestId = stringOf(body, 'request_id')
  if (!isRecord(key))
    throw invalidResponse('webhookVerificationKeyGet', 'key is missing', requestId)
  const fields = {
    alg: stringOf(key, 'alg'),
    crv: stringOf(key, 'crv'),
    kid: stringOf(key, 'kid'),
    kty: stringOf(key, 'kty'),
    use: stringOf(key, 'use'),
    x: stringOf(key, 'x'),
    y: stringOf(key, 'y'),
  }
  const createdAt = key.created_at
  const expiredAt = key.expired_at
  if (
    !fields.alg ||
    !fields.crv ||
    !fields.kid ||
    !fields.kty ||
    !fields.use ||
    !fields.x ||
    !fields.y ||
    typeof createdAt !== 'number' ||
    (expiredAt !== null && expiredAt !== undefined && typeof expiredAt !== 'number')
  ) {
    throw invalidResponse('webhookVerificationKeyGet', 'key lacks a JWK field', requestId)
  }
  return {
    alg: fields.alg,
    crv: fields.crv,
    kid: fields.kid,
    kty: fields.kty,
    use: fields.use,
    x: fields.x,
    y: fields.y,
    created_at: createdAt,
    expired_at: typeof expiredAt === 'number' ? expiredAt : null,
  }
}

/** Fetched (or in-flight) verification keys by base URL and `kid`. */
const keyCache = new Map<string, { key: Promise<PlaidWebhookVerificationKey>; fetchedAt: number }>()

/**
 * Fetches the verification key for a `kid` through a per-process cache, so
 * a burst of webhooks costs one Plaid call. A failed fetch is not cached,
 * and a cached key is fetched again after {@link PLAID_WEBHOOK_KEY_CACHE_TTL_MS}
 * so a key Plaid retires stops being trusted.
 *
 * @param keyId - The `kid` from the webhook JWT's header.
 * @returns The key.
 * @throws {PlaidApiError} When the key could not be fetched.
 */
export const fetchCachedPlaidWebhookVerificationKey: PlaidWebhookKeyFetcher = async (keyId) => {
  const cacheKey = `${resolveBaseUrl()}\n${keyId}`
  const now = Date.now()
  const cached = keyCache.get(cacheKey)
  if (cached && now - cached.fetchedAt < PLAID_WEBHOOK_KEY_CACHE_TTL_MS) return cached.key

  const entry = { key: fetchPlaidWebhookVerificationKey(keyId), fetchedAt: now }
  keyCache.set(cacheKey, entry)
  try {
    return await entry.key
  } catch (error) {
    if (keyCache.get(cacheKey) === entry) keyCache.delete(cacheKey)
    throw error
  }
}

/**
 * Forgets every cached verification key (the next webhook fetches its key
 * from Plaid again).
 */
export const clearPlaidWebhookKeyCache = (): void => {
  keyCache.clear()
}

/**
 * Verifies a Plaid webhook and returns its parsed body.
 *
 * FAILS CLOSED — throws `PlaidWebhookVerificationError` (never returns
 * unverified data) when:
 * - the `Plaid-Verification` header is missing, repeated or not a compact JWT
 * - the JWT header's `alg` is anything but `ES256`, it has no `kid`, or it
 *   carries `crit` extensions
 * - the key Plaid publishes for `kid` is retired (`expired_at` set) or is not
 *   an EC P-256 signing key
 * - the signature does not verify against that key
 * - `iat` is missing, older than 5 minutes, or more than 60 s in the future
 * - `request_body_sha256` does not equal the SHA-256 of `rawBody`
 *   (compared in constant time)
 * - the body is not a JSON object with `webhook_type` and `webhook_code`
 *
 * The time and body checks run on the decoded payload before the key is
 * fetched (so a stale or replayed webhook costs no Plaid call); the payload
 * is trusted only once the signature over those same bytes verifies.
 *
 * @param rawBody - The request body EXACTLY as received (a string or Buffer —
 *   `req.rawBody` in a molecule Express app, `await req.text()` in a fetch
 *   handler). A parsed-then-re-serialized body never matches.
 * @param plaidVerificationJwt - The `Plaid-Verification` header value
 *   (`req.headers['plaid-verification']`).
 * @param fetchVerificationKey - Looks up the key for a `kid`; defaults to a
 *   cached `POST /webhook_verification_key/get`.
 * @returns The verified webhook body.
 * @throws {PlaidWebhookVerificationError} When any check above fails — answer 401.
 * @throws {PlaidApiError} When the verification key could not be fetched —
 *   answer 500 so Plaid retries.
 */
export async function verifyWebhookJwt(
  rawBody: string | Uint8Array,
  plaidVerificationJwt: string | readonly string[] | null | undefined,
  fetchVerificationKey: PlaidWebhookKeyFetcher = fetchCachedPlaidWebhookVerificationKey,
): Promise<PlaidWebhookBody> {
  if (typeof rawBody !== 'string' && !(rawBody instanceof Uint8Array)) {
    throw new PlaidWebhookVerificationError(
      'invalid-body',
      'rawBody must be the raw request body (a string or Buffer) exactly as received — pass req.rawBody (or await req.text()), never the parsed req.body.',
    )
  }

  const jwt = jwtFromHeader(plaidVerificationJwt)
  const parts = jwt.split('.')
  if (
    jwt.length > MAX_JWT_LENGTH ||
    parts.length !== 3 ||
    !parts.every((part) => BASE64URL_SEGMENT.test(part))
  ) {
    throw new PlaidWebhookVerificationError(
      'malformed-jwt',
      'The Plaid-Verification header is not a compact JWT.',
    )
  }
  const [headerSegment, payloadSegment, signatureSegment] = parts as [string, string, string]

  const header = decodeSegment(headerSegment)
  const payload = decodeSegment(payloadSegment)
  if (!header || !payload) {
    throw new PlaidWebhookVerificationError(
      'malformed-jwt',
      'The Plaid-Verification JWT header or payload is not a JSON object.',
    )
  }
  if (header.alg !== 'ES256') {
    throw new PlaidWebhookVerificationError(
      'unsupported-alg',
      'The Plaid-Verification JWT is not signed with ES256 — only ES256 is accepted.',
    )
  }
  const kid = header.kid
  if (typeof kid !== 'string' || kid === '' || kid.length > MAX_KID_LENGTH || 'crit' in header) {
    throw new PlaidWebhookVerificationError(
      'malformed-jwt',
      'The Plaid-Verification JWT header has no usable kid, or carries crit extensions.',
    )
  }

  const iat = payload.iat
  const now = Math.floor(Date.now() / 1000)
  if (
    typeof iat !== 'number' ||
    !Number.isFinite(iat) ||
    now - iat > PLAID_WEBHOOK_MAX_AGE_SECONDS ||
    iat - now > PLAID_WEBHOOK_CLOCK_SKEW_SECONDS
  ) {
    throw new PlaidWebhookVerificationError(
      'stale',
      `The webhook's iat is missing or outside the ${PLAID_WEBHOOK_MAX_AGE_SECONDS}-second window — a replay, or this server's clock is wrong.`,
    )
  }

  const claimedHash = payload.request_body_sha256
  const bodyBytes =
    typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : Buffer.from(rawBody)
  const actualHash = createHash('sha256').update(bodyBytes).digest()
  if (
    typeof claimedHash !== 'string' ||
    !SHA256_HEX.test(claimedHash) ||
    !timingSafeEqual(actualHash, Buffer.from(claimedHash, 'hex'))
  ) {
    throw new PlaidWebhookVerificationError(
      'body-mismatch',
      'The body does not match the webhook signature — pass the raw body exactly as received (req.rawBody / await req.text()), not a re-serialized req.body.',
    )
  }

  const signature = Buffer.from(signatureSegment, 'base64url')
  if (signature.length !== 64) {
    throw new PlaidWebhookVerificationError(
      'malformed-jwt',
      'The Plaid-Verification JWT signature is not a 64-byte ES256 signature.',
    )
  }
  const publicKey = importVerificationKey(await fetchVerificationKey(kid), kid)
  const signed = verify(
    'sha256',
    Buffer.from(`${headerSegment}.${payloadSegment}`, 'ascii'),
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    signature,
  )
  if (!signed) {
    throw new PlaidWebhookVerificationError(
      'bad-signature',
      'The Plaid-Verification JWT signature does not verify — the request did not come from Plaid.',
    )
  }

  let body: unknown
  try {
    body = JSON.parse(bodyBytes.toString('utf8'))
  } catch (error) {
    throw new PlaidWebhookVerificationError('invalid-body', 'The webhook body is not JSON.', error)
  }
  if (
    !isRecord(body) ||
    typeof body.webhook_type !== 'string' ||
    typeof body.webhook_code !== 'string'
  ) {
    throw new PlaidWebhookVerificationError(
      'invalid-body',
      'The webhook body has no webhook_type / webhook_code.',
    )
  }
  return { ...body, webhook_type: body.webhook_type, webhook_code: body.webhook_code }
}
