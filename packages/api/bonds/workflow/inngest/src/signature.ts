/**
 * `X-Inngest-Signature` signing and verification.
 *
 * Inngest signs every request it sends to an app (function calls to a serve
 * endpoint, webhook deliveries) with `X-Inngest-Signature: t=<unix seconds>&s=<hex>`,
 * where `s` is HMAC-SHA256 over the raw request body followed by `t`, keyed
 * with the environment's signing key minus its `signkey-<env>-` prefix — the
 * same scheme Inngest's SDKs implement.
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so a missing
// INNGEST_SIGNING_KEY names its dashboard page.
import './secrets.js'

import { requireSigningKeys } from './config.js'
import type { InngestSignatureFailureReason, InngestSignatureVerifyOptions } from './types.js'

/** The (lower-cased) request header carrying Inngest's signature. */
export const INNGEST_SIGNATURE_HEADER = 'x-inngest-signature'

/** Default allowed distance between a signature's timestamp and now, in seconds (as Inngest's SDKs use). */
export const INNGEST_SIGNATURE_TOLERANCE_SECONDS = 300

/** What the signing key is needed for, named in a config-missing error. */
const VERIFY_CAPABILITY = 'Inngest request signature verification'

/** The message for each failure reason — safe to return to the unauthenticated caller. */
const FAILURE_MESSAGES: Record<InngestSignatureFailureReason, string> = {
  missing: 'Missing X-Inngest-Signature header',
  malformed: 'Malformed X-Inngest-Signature header',
  expired: 'X-Inngest-Signature timestamp is outside the allowed window',
  mismatch: 'X-Inngest-Signature does not match the request body',
}

/**
 * Thrown by {@link verifyInngestSignature} when a request is not provably from Inngest.
 *
 * Unlike vendor errors, this one IS tagged with `statusCode: 401` and an
 * `errorKey`: it describes the caller's own request, so the API error
 * middleware answers 401 instead of a generic 500.
 */
export class InngestSignatureError extends Error {
  /** Why verification failed. */
  readonly reason: InngestSignatureFailureReason
  /** HTTP status the API error middleware answers with. */
  readonly statusCode = 401
  /** Machine-readable error key the API error middleware returns. */
  readonly errorKey = 'workflow.error.invalidSignature'

  /**
   * Builds the error for one failure reason.
   *
   * @param reason - Why verification failed.
   */
  constructor(reason: InngestSignatureFailureReason) {
    super(FAILURE_MESSAGES[reason])
    this.name = 'InngestSignatureError'
    this.reason = reason
  }
}

/**
 * Strips the `signkey-<env>-` prefix Inngest puts in front of the key material.
 *
 * @param signingKey - The signing key as shown in the dashboard.
 * @returns The key material used as the HMAC key.
 */
const normalizeSigningKey = (signingKey: string): string =>
  signingKey.trim().replace(/^signkey-\w+-/, '')

/**
 * Computes the raw HMAC for one body, timestamp and key.
 *
 * @param body - The raw request body.
 * @param timestamp - The signature timestamp, as the decimal string sent in `t`.
 * @param signingKey - The signing key (prefix optional).
 * @returns The 32-byte digest.
 */
const computeMac = (body: string | Uint8Array, timestamp: string, signingKey: string): Buffer =>
  createHmac('sha256', normalizeSigningKey(signingKey)).update(body).update(timestamp).digest()

/**
 * Checks that a body is the RAW request body, not a parsed object.
 *
 * @param body - The value passed as the body.
 * @throws {TypeError} When it is neither a string nor bytes.
 */
function assertRawBody(body: unknown): asserts body is string | Uint8Array {
  if (typeof body !== 'string' && !(body instanceof Uint8Array)) {
    throw new TypeError(
      'Inngest signatures cover the RAW request body: pass the body as a string or Buffer ' +
        '(e.g. express.raw({ type: "application/json" })), never the parsed JSON object.',
    )
  }
}

/**
 * Builds an `X-Inngest-Signature` value for a body — for tests, and for an app
 * that must sign its responses to Inngest.
 *
 * @param body - The raw body to sign.
 * @param signingKey - The signing key (with or without its `signkey-<env>-` prefix).
 * @param timestampSeconds - The signature time in Unix seconds (defaults to now).
 * @returns The header value, `t=<seconds>&s=<hex>`.
 * @throws {TypeError} When `body` is not a string or bytes, or `signingKey` is empty.
 */
export function createInngestSignature(
  body: string | Uint8Array,
  signingKey: string,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): string {
  assertRawBody(body)
  if (typeof signingKey !== 'string' || normalizeSigningKey(signingKey) === '') {
    throw new TypeError('createInngestSignature() needs a non-empty signing key')
  }
  const timestamp = String(Math.floor(timestampSeconds))
  return `t=${timestamp}&s=${computeMac(body, timestamp, signingKey).toString('hex')}`
}

/**
 * Verifies that a request was signed by Inngest with this environment's
 * `INNGEST_SIGNING_KEY` (or `INNGEST_SIGNING_KEY_FALLBACK` during a rotation).
 *
 * Call it with the RAW body before trusting anything in the request. Both a
 * stale and a future timestamp beyond the tolerance are refused (replay
 * protection), and digests are compared in constant time.
 *
 * @param body - The raw request body (string or Buffer), exactly as received.
 * @param signatureHeader - The `X-Inngest-Signature` header value (`req.headers['x-inngest-signature']`).
 * @param options - Clock and tolerance overrides.
 * @throws {Error} A tagged config-missing error when `INNGEST_SIGNING_KEY` is unset.
 * @throws {TypeError} When `body` is a parsed object instead of the raw body.
 * @throws {InngestSignatureError} When the header is missing, malformed, expired or does not match (401).
 */
export function verifyInngestSignature(
  body: string | Uint8Array,
  signatureHeader: string | readonly string[] | null | undefined,
  options: InngestSignatureVerifyOptions = {},
): void {
  const keys = requireSigningKeys(VERIFY_CAPABILITY)
  assertRawBody(body)

  const tolerance = options.toleranceSeconds ?? INNGEST_SIGNATURE_TOLERANCE_SECONDS
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new TypeError('toleranceSeconds must be a finite, non-negative number')
  }

  if (signatureHeader === null || signatureHeader === undefined || signatureHeader === '') {
    throw new InngestSignatureError('missing')
  }
  if (typeof signatureHeader !== 'string') {
    if (signatureHeader.length === 0) throw new InngestSignatureError('missing')
    if (signatureHeader.length > 1) throw new InngestSignatureError('malformed')
  }
  const header = typeof signatureHeader === 'string' ? signatureHeader : signatureHeader[0]

  const params = new URLSearchParams(header)
  const timestamp = params.get('t') ?? ''
  const signature = params.get('s') ?? ''
  if (!/^\d{1,12}$/.test(timestamp) || !/^[0-9a-f]{64}$/.test(signature)) {
    throw new InngestSignatureError('malformed')
  }

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (Math.abs(now - Number(timestamp)) > tolerance) {
    throw new InngestSignatureError('expired')
  }

  const provided = Buffer.from(signature, 'hex')
  const matches = keys.some((key) => {
    const expected = computeMac(body, timestamp, key)
    return expected.length === provided.length && timingSafeEqual(expected, provided)
  })
  if (!matches) throw new InngestSignatureError('mismatch')
}
