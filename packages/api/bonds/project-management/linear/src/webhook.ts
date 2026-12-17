/**
 * Linear webhook request validation.
 *
 * Linear signs each webhook request with `hex(HMAC-SHA256(secret, rawBody))`
 * in the `Linear-Signature` header, and puts the send time (Unix
 * milliseconds) in the signed body as `webhookTimestamp`. Uses ONLY
 * `node:crypto`: `createHmac` for the digest and `timingSafeEqual` for the
 * comparison.
 *
 * @see https://linear.app/developers/webhooks#securing-webhooks
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

/** The header Linear puts the signature in (lower-case, as Node exposes it). */
export const LINEAR_SIGNATURE_HEADER = 'linear-signature'

/** The signed body field holding the send time, in Unix milliseconds. */
export const LINEAR_WEBHOOK_TIMESTAMP_FIELD = 'webhookTimestamp'

/** How far a signed request's `webhookTimestamp` may be from now, in milliseconds (Linear's guidance). */
export const LINEAR_WEBHOOK_TOLERANCE_MS = 60 * 1000

/** A hex HMAC-SHA256 digest: 32 bytes → 64 hex characters. */
const SIGNATURE_FORMAT = /^[0-9a-f]{64}$/i

/** Options for {@link verifyWebhookSignature}. */
export interface LinearWebhookVerifyOptions {
  /**
   * The replay guard: how far the signed `webhookTimestamp` may be from now,
   * in milliseconds. Defaults to {@link LINEAR_WEBHOOK_TOLERANCE_MS} (one
   * minute). `false` turns the guard off — only for replaying stored
   * deliveries in tests; a live endpoint should keep it.
   */
  toleranceMs?: number | false
  /** Current time in Unix milliseconds; injectable for tests. Defaults to `Date.now()`. */
  now?: number
}

/**
 * Reads a single header value; a repeated header (an array) is not a valid
 * Linear request.
 * @param value - The raw header value.
 * @returns The value, or `undefined` when absent, empty or repeated.
 */
const single = (value: string | string[] | null | undefined): string | undefined =>
  typeof value === 'string' && value !== '' ? value.trim() : undefined

/**
 * Reads `webhookTimestamp` from the signed body.
 * @param body - The raw body bytes (already authenticated).
 * @returns The timestamp, or `undefined` when the body has no numeric one.
 */
const signedTimestamp = (body: Buffer): number | undefined => {
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch (_error) {
    // Intentional: a body that is not JSON has no timestamp; the caller
    // rejects the request, so there is nothing to log here.
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const value = (parsed as Record<string, unknown>)[LINEAR_WEBHOOK_TIMESTAMP_FIELD]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Verifies that a webhook request came from Linear and, by default, that it
 * was sent within the last minute.
 *
 * FAILS CLOSED — returns `false` (never throws, never "assume valid") when the
 * signature header is missing, repeated or malformed, the signature does not
 * match, or (with the replay guard on) the signed `webhookTimestamp` is
 * missing or more than `toleranceMs` from now. Only the timestamp inside the
 * signed body is trusted, never a header. Throws only for a server-side
 * mistake that would otherwise reject every request: the secret is not
 * configured, `rawBody` is not a string or Buffer, or `toleranceMs` is invalid.
 *
 * @param rawBody - The request body EXACTLY as received (string or Buffer). A
 *   parsed and re-serialized object has different bytes and fails every valid
 *   request — capture it with `express.raw({ type: 'application/json' })`.
 * @param signatureHeader - The `Linear-Signature` header value
 *   (`req.headers['linear-signature']`).
 * @param secret - The webhook signing secret; defaults to
 *   `LINEAR_WEBHOOK_SECRET`, read on each call.
 * @param options - The replay guard's tolerance and an injectable clock.
 * @returns `true` only when the signature is authentic (and fresh, with the guard on).
 * @throws {Error} A tagged config-missing error when no secret is configured.
 * @throws {TypeError} When `rawBody` is not a string or Buffer, or `toleranceMs` is invalid.
 */
export const verifyWebhookSignature = (
  rawBody: string | Uint8Array,
  signatureHeader: string | string[] | null | undefined,
  secret?: string,
  options: LinearWebhookVerifyOptions = {},
): boolean => {
  const key = secret || process.env.LINEAR_WEBHOOK_SECRET
  if (!key) {
    throw configNotConfiguredError('LINEAR_WEBHOOK_SECRET', 'Linear webhook verification')
  }
  const body = rawBody as unknown
  if (typeof body !== 'string' && !(body instanceof Uint8Array)) {
    throw new TypeError(
      'verifyWebhookSignature rawBody must be the raw request body (string or Buffer), not a ' +
        "parsed object — capture it with express.raw({ type: 'application/json' })",
    )
  }
  const tolerance = options.toleranceMs ?? LINEAR_WEBHOOK_TOLERANCE_MS
  if (tolerance !== false && !(typeof tolerance === 'number' && tolerance > 0)) {
    throw new TypeError(
      'verifyWebhookSignature toleranceMs must be a positive number of milliseconds, or false ' +
        'to turn the replay guard off',
    )
  }

  const signature = single(signatureHeader)
  if (!signature || !SIGNATURE_FORMAT.test(signature)) return false

  const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body)
  const expected = createHmac('sha256', key).update(bytes).digest()
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return false

  // Freshness is checked only AFTER the digest matches, so an unauthenticated
  // caller cannot use the timestamp check to probe anything.
  if (tolerance === false) return true
  const timestamp = signedTimestamp(bytes)
  if (timestamp === undefined) return false
  const now = options.now ?? Date.now()
  return Math.abs(now - timestamp) <= tolerance
}
