/**
 * Zendesk webhook signature verification.
 *
 * Zendesk signs each webhook request with the webhook's signing secret:
 * `X-Zendesk-Webhook-Signature` is `base64(HMAC-SHA256(secret, timestamp +
 * rawBody))`, where `timestamp` is the `X-Zendesk-Webhook-Signature-Timestamp`
 * header. Uses ONLY `node:crypto`: `createHmac` for the digest and
 * `timingSafeEqual` for the comparison.
 *
 * @see https://developer.zendesk.com/documentation/webhooks/verifying/
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

/** The signature header (lower-case, as Node exposes it). */
export const ZENDESK_SIGNATURE_HEADER = 'x-zendesk-webhook-signature'

/** The signature timestamp header (lower-case, as Node exposes it). */
export const ZENDESK_SIGNATURE_TIMESTAMP_HEADER = 'x-zendesk-webhook-signature-timestamp'

/**
 * How far the signature timestamp may be from the server clock, in seconds,
 * before the request is refused as a replay.
 */
export const ZENDESK_WEBHOOK_TOLERANCE_SECONDS = 300

/** A base64 SHA-256 digest: 43 characters and one `=` of padding. */
const SIGNATURE_FORMAT = /^[A-Za-z0-9+/]{43}=$/

/** An ISO 8601 date-time with a zone (Zendesk's form), or Unix seconds. */
const TIMESTAMP_FORMAT =
  /^(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})|\d{1,11})$/

/**
 * Reads the signing time from the timestamp header.
 * @param timestamp - The header value.
 * @returns Milliseconds since the epoch, or `undefined` when the value is not a time.
 */
const signedAtOf = (timestamp: string): number | undefined => {
  if (!TIMESTAMP_FORMAT.test(timestamp)) return undefined
  const time = /^\d+$/.test(timestamp) ? Number(timestamp) * 1000 : Date.parse(timestamp)
  return Number.isFinite(time) ? time : undefined
}

/**
 * Verifies that a webhook request came from Zendesk, recently.
 *
 * FAILS CLOSED — returns `false` (never throws, never "assume valid") when
 * either header is missing, repeated or malformed, the timestamp is more
 * than `ZENDESK_WEBHOOK_TOLERANCE_SECONDS` (5 minutes) from now, or the
 * signature does not match. Throws only for a server-side mistake that
 * would otherwise reject every request: no secret is configured, or
 * `rawBody` is a parsed object instead of the raw bytes.
 *
 * A request replayed inside the window still verifies: deduplicate
 * deliveries on the `X-Zendesk-Webhook-Invocation-Id` header.
 *
 * @param rawBody - The request body EXACTLY as received (string or Buffer;
 *   empty for a webhook that sends none). A parsed and re-serialized object
 *   has different bytes and fails every valid request — capture it with
 *   `express.raw({ type: 'application/json' })` (the webhook's request format).
 * @param signatureHeader - `req.headers['x-zendesk-webhook-signature']`.
 * @param timestampHeader - `req.headers['x-zendesk-webhook-signature-timestamp']`.
 * @param secret - The webhook's signing secret; defaults to `ZENDESK_WEBHOOK_SECRET`, read on each call.
 * @returns `true` only when the signature is authentic and recent.
 * @throws {Error} A tagged config-missing error when no signing secret is configured.
 * @throws {TypeError} When `rawBody` is not a string or Buffer.
 */
export const verifyWebhookSignature = (
  rawBody: string | Uint8Array,
  signatureHeader: string | string[] | undefined,
  timestampHeader: string | string[] | undefined,
  secret?: string,
): boolean => {
  const key = secret || process.env.ZENDESK_WEBHOOK_SECRET
  if (!key) {
    throw configNotConfiguredError('ZENDESK_WEBHOOK_SECRET', 'Zendesk webhook verification')
  }
  const raw = rawBody as unknown
  if (typeof raw !== 'string' && !(raw instanceof Uint8Array)) {
    throw new TypeError(
      'verifyWebhookSignature rawBody must be the raw request body (string or Buffer), not a ' +
        "parsed object — capture it with express.raw({ type: 'application/json' })",
    )
  }
  if (typeof signatureHeader !== 'string' || typeof timestampHeader !== 'string') return false
  const signature = signatureHeader.trim()
  if (!SIGNATURE_FORMAT.test(signature)) return false
  const signedAt = signedAtOf(timestampHeader.trim())
  if (
    signedAt === undefined ||
    Math.abs(Date.now() - signedAt) > ZENDESK_WEBHOOK_TOLERANCE_SECONDS * 1000
  ) {
    return false
  }

  const body = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.from(raw)
  const expected = createHmac('sha256', key)
    .update(Buffer.from(timestampHeader.trim(), 'utf8'))
    .update(body)
    .digest()
  const received = Buffer.from(signature, 'base64')
  return expected.length === received.length && timingSafeEqual(expected, received)
}
