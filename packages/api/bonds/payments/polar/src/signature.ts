/**
 * Polar webhook signature primitives — Standard Webhooks verification over
 * Node's built-in `node:crypto`.
 *
 * @remarks
 * Polar signs every delivery with three headers: `webhook-id`,
 * `webhook-timestamp` (Unix seconds) and `webhook-signature`
 * (`v1,<base64 HMAC-SHA256>`, several space-separated while a secret rotates).
 * The HMAC covers `${id}.${timestamp}.${rawBody}`.
 *
 * The HMAC KEY depends on when the endpoint's secret was generated, and the
 * secret alone does not say which:
 *
 * - on or after 8 September 2026 — Standard Webhooks: the secret is
 *   `whsec_<base64>` and the key is the base64-DECODED part after the prefix;
 * - before that — Polar's original scheme: the key is the UTF-8 bytes of the
 *   WHOLE secret string, prefix included.
 *
 * {@link verifyWebhookSignature} therefore tries both keys, exactly as Polar's
 * own SDKs do. Both are derived from the same secret, so accepting either
 * admits nothing a holder of the secret could not already sign.
 *
 * @see https://polar.sh/docs/integrate/webhooks/delivery
 * @see https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

/** The header carrying the event id. Identical on every retry and redelivery of one event. */
export const POLAR_WEBHOOK_ID_HEADER = 'webhook-id'

/** The header carrying the Unix timestamp (seconds) of this delivery attempt. */
export const POLAR_WEBHOOK_TIMESTAMP_HEADER = 'webhook-timestamp'

/** The header carrying the `v1,<base64>` signature(s). */
export const POLAR_WEBHOOK_SIGNATURE_HEADER = 'webhook-signature'

/** The prefix of a Standard Webhooks secret. Optional on the configured value. */
export const POLAR_WEBHOOK_SECRET_PREFIX = 'whsec_'

/** Default maximum distance, in seconds, between a delivery's timestamp and now. */
export const DEFAULT_SIGNATURE_TOLERANCE_SECONDS = 300

/** The byte length of an HMAC-SHA256 digest. */
const SHA256_BYTES = 32

/** Standard-alphabet base64 with optional padding — nothing else decodes to a key or a signature. */
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

/**
 * Decodes strict base64. `Buffer.from(value, 'base64')` alone silently skips
 * characters outside the alphabet, which would turn garbage into a short key.
 *
 * @param value - The text to decode.
 * @returns The decoded bytes, or `null` when the text is not base64 or decodes to nothing.
 */
const decodeBase64 = (value: string): Buffer | null => {
  if (!BASE64_PATTERN.test(value)) return null
  const decoded = Buffer.from(value, 'base64')
  return decoded.length > 0 ? decoded : null
}

/**
 * Derives every HMAC key a Polar webhook secret can stand for.
 *
 * @param secret - The endpoint's secret, with or without the `whsec_` prefix.
 * @returns The Standard Webhooks key (when the secret is base64 after its optional prefix) followed by the UTF-8 bytes of the whole secret; an empty array for an empty secret, so nothing can verify against a key anyone could guess.
 */
export const resolveSigningKeys = (secret: string): Buffer[] => {
  if (!secret) return []

  const keys: Buffer[] = []
  const encoded = secret.startsWith(POLAR_WEBHOOK_SECRET_PREFIX)
    ? secret.slice(POLAR_WEBHOOK_SECRET_PREFIX.length)
    : secret
  const standardKey = decodeBase64(encoded)
  if (standardKey) keys.push(standardKey)
  keys.push(Buffer.from(secret, 'utf8'))

  return keys
}

/**
 * Extracts the `v1` signatures from a `webhook-signature` header.
 *
 * @param header - The raw header value, e.g. `v1,K5oZfzN95Z…= v1,second…=`.
 * @returns The decoded 32-byte digests. Entries of another version, malformed entries and entries of the wrong length are dropped.
 */
export const parseSignatureHeader = (header: string): Buffer[] => {
  const signatures: Buffer[] = []

  for (const entry of header.trim().split(/\s+/)) {
    const comma = entry.indexOf(',')
    if (comma <= 0 || entry.slice(0, comma) !== 'v1') continue
    const decoded = decodeBase64(entry.slice(comma + 1))
    if (decoded && decoded.length === SHA256_BYTES) signatures.push(decoded)
  }

  return signatures
}

/**
 * Computes the HMAC-SHA256 digest Polar puts in `webhook-signature`.
 *
 * @param key - The HMAC key, from {@link resolveSigningKeys}.
 * @param id - The `webhook-id` header value.
 * @param timestamp - The `webhook-timestamp` header value, verbatim.
 * @param rawBody - The request body EXACTLY as sent.
 * @returns The 32-byte digest; base64-encode it and prefix `v1,` to get a header value.
 */
export const computeWebhookSignature = (
  key: Buffer,
  id: string,
  timestamp: string,
  rawBody: string | Buffer,
): Buffer => {
  const body = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody
  return createHmac('sha256', key)
    .update(Buffer.concat([Buffer.from(`${id}.${timestamp}.`, 'utf8'), body]))
    .digest()
}

/**
 * The parts of a signed Polar webhook delivery.
 */
export interface WebhookSignatureInput {
  /** The request body EXACTLY as received. Re-serializing a parsed object changes the bytes and fails verification on valid requests. */
  rawBody: string | Buffer
  /** The `webhook-id` header value. */
  id: string
  /** The `webhook-timestamp` header value (Unix seconds). */
  timestamp: string
  /** The `webhook-signature` header value. */
  signature: string
  /** The endpoint's secret, with or without the `whsec_` prefix. */
  secret: string
  /** Maximum accepted distance between `timestamp` and now, in seconds. Defaults to 300. */
  toleranceSeconds?: number
  /** Current time in milliseconds since the epoch; injectable for tests. */
  now?: number
}

/**
 * Verifies a Polar webhook delivery's signature and freshness.
 *
 * FAILS CLOSED — returns `false` (never throws, never "assume valid") when the
 * secret is empty, the id is empty, the timestamp is not whole seconds, the
 * header holds no well-formed `v1` signature, no signature matches either key
 * the secret stands for, or the timestamp is further from now than the
 * tolerance (the replay window, applied to past AND future timestamps).
 *
 * Digests are compared with `timingSafeEqual`, and every candidate is checked
 * before answering, so the response time says nothing about which one matched.
 *
 * @param input - The body, the three header values and the secret.
 * @returns `true` only when a signature is authentic and inside the replay window.
 */
export const verifyWebhookSignature = (input: WebhookSignatureInput): boolean => {
  const { rawBody, id, timestamp, signature, secret } = input
  const toleranceSeconds = input.toleranceSeconds ?? DEFAULT_SIGNATURE_TOLERANCE_SECONDS
  const now = input.now ?? Date.now()

  if (!id || !/^\d+$/.test(timestamp)) return false

  const signatures = parseSignatureHeader(signature)
  const keys = resolveSigningKeys(secret)
  if (signatures.length === 0 || keys.length === 0) return false

  let authentic = false
  for (const key of keys) {
    const expected = computeWebhookSignature(key, id, timestamp, rawBody)
    for (const candidate of signatures) {
      if (timingSafeEqual(candidate, expected)) authentic = true
    }
  }
  if (!authentic) return false

  // Freshness is checked only AFTER a digest matches, so an unauthenticated
  // caller cannot use the timestamp check to probe anything.
  return Math.abs(now / 1000 - Number(timestamp)) <= toleranceSeconds
}
