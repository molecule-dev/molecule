/**
 * Paddle webhook signature verification — HMAC-SHA256 over
 * `<timestamp>:<raw body>`, carried in the `Paddle-Signature` header.
 *
 * @remarks
 * Uses ONLY Node's built-in `node:crypto` (no new dependency): `createHmac` for
 * the digest and `timingSafeEqual` for every comparison, so a valid signature
 * cannot be recovered one byte at a time from response timing.
 *
 * @see https://developer.paddle.com/webhooks/about/signature-verification
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

/** The header Paddle puts its webhook signature in (`ts=<unix seconds>;h1=<hex digest>`). */
export const PADDLE_SIGNATURE_HEADER = 'paddle-signature'

/**
 * Default maximum distance, in seconds, between a webhook's signed timestamp
 * and now before the webhook is treated as a replay.
 */
export const DEFAULT_SIGNATURE_TOLERANCE_SECONDS = 300

/**
 * Compares two strings in constant time.
 *
 * `timingSafeEqual` throws on a length mismatch, which would itself leak the
 * expected length, so both sides are hashed to a fixed-width digest first.
 *
 * @param a - The first string.
 * @param b - The second string.
 * @returns `true` when the strings are byte-identical.
 */
export const constantTimeEquals = (a: string, b: string): boolean => {
  const digestA = createHmac('sha256', 'molecule-compare').update(a).digest()
  const digestB = createHmac('sha256', 'molecule-compare').update(b).digest()
  return timingSafeEqual(digestA, digestB)
}

/** The parsed parts of a `Paddle-Signature` header. */
export interface ParsedSignatureHeader {
  /** The Unix timestamp (seconds) Paddle signed the request at, exactly as sent. */
  timestamp: string
  /**
   * Every `h1` digest in the header. Paddle sends more than one while a
   * destination's secret key is being rotated; a request is authentic when ANY
   * of them matches.
   */
  signatures: string[]
}

/**
 * Parses a `Paddle-Signature` header value.
 *
 * @param header - The raw header value, e.g. `ts=1700000000;h1=abc123…`.
 * @returns The `ts` value and every `h1` value, or `null` when the header has no `ts`, more than one `ts`, or no `h1`.
 */
export const parseSignatureHeader = (header: string): ParsedSignatureHeader | null => {
  let timestamp: string | undefined
  const signatures: string[] = []

  for (const segment of header.split(';')) {
    const index = segment.indexOf('=')
    if (index <= 0) continue
    const key = segment.slice(0, index).trim()
    const value = segment.slice(index + 1).trim()
    if (!value) continue

    if (key === 'ts') {
      // Two timestamps make the signed payload ambiguous — reject outright
      // rather than pick one.
      if (timestamp !== undefined) return null
      timestamp = value
    } else if (key === 'h1') {
      signatures.push(value)
    }
  }

  if (!timestamp || signatures.length === 0) return null

  return { timestamp, signatures }
}

/**
 * Computes the signature Paddle sends for a webhook: the hex HMAC-SHA256 of
 * `<timestamp>:<raw body>`, keyed with the destination's secret key.
 *
 * @param rawBody - The raw request body EXACTLY as received.
 * @param timestamp - The `ts` value from the `Paddle-Signature` header.
 * @param secret - The notification destination's secret key (`pdl_ntfset_…`).
 * @returns The lower-case hex digest.
 */
export const computeWebhookSignature = (
  rawBody: string | Buffer,
  timestamp: string,
  secret: string,
): string => {
  const body = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody
  return createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${timestamp}:`, 'utf8'), body]))
    .digest('hex')
}

/**
 * Verifies a Paddle webhook's signature.
 *
 * FAILS CLOSED — returns `false` (never throws, never "assume valid") when:
 * - the secret is empty
 * - the header is malformed, or its `ts` is not a plain run of digits
 * - none of the header's `h1` digests equals the recomputed one
 * - `ts` is further from now than `toleranceSeconds` (replay window)
 *
 * @param rawBody - The raw request body EXACTLY as received. Re-serializing a parsed object (`JSON.parse` → `JSON.stringify`) changes the bytes and fails verification on valid requests — Express needs `express.raw()` (or a `rawBody` capture in its json verify hook).
 * @param header - The `Paddle-Signature` header value.
 * @param secret - The notification destination's secret key (`pdl_ntfset_…`).
 * @param toleranceSeconds - Maximum accepted distance between `ts` and now, in seconds. Defaults to 300. Paddle signs every delivery attempt afresh, so this only needs to cover clock skew and request latency — never the delay between retries.
 * @param now - Current time in milliseconds since the epoch; injectable for tests.
 * @returns `true` only when the signature is authentic and inside the replay window.
 */
export const verifyWebhookSignature = (
  rawBody: string | Buffer,
  header: string,
  secret: string,
  toleranceSeconds: number = DEFAULT_SIGNATURE_TOLERANCE_SECONDS,
  now: number = Date.now(),
): boolean => {
  // An empty key still produces a digest, and one anybody can compute.
  if (!secret) return false

  const parsed = parseSignatureHeader(header)
  if (!parsed) return false

  // `Number()` would also accept '1e9', ' 12 ' and '0x10'; Paddle only ever
  // sends decimal digits.
  if (!/^\d{1,12}$/.test(parsed.timestamp)) return false
  const timestampSeconds = Number(parsed.timestamp)

  const expected = computeWebhookSignature(rawBody, parsed.timestamp, secret)

  // Compare against every digest without stopping at the first match, so the
  // time taken does not depend on which one (if any) matched.
  let matched = false
  for (const signature of parsed.signatures) {
    if (constantTimeEquals(expected, signature)) matched = true
  }
  if (!matched) return false

  // Check freshness only AFTER the digest matches, so an unauthenticated caller
  // cannot use the timestamp check to probe anything.
  return Math.abs(now / 1000 - timestampSeconds) <= toleranceSeconds
}
