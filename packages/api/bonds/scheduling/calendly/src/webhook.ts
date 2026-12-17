/**
 * Calendly webhook request validation.
 *
 * Calendly signs each delivery with
 * `Calendly-Webhook-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>`, where
 * the HMAC is keyed with the subscription's signing key over
 * `"<t>." + rawBody`. Uses ONLY `node:crypto`: `createHmac` for the digest and
 * `timingSafeEqual` for the comparison.
 *
 * @see https://developer.calendly.com/docs/webhooks/overview
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

/** The header Calendly puts the signature in (lower-case, as Node exposes it). */
export const CALENDLY_SIGNATURE_HEADER = 'calendly-webhook-signature'

/**
 * How old (or how far in the future) a signature's timestamp may be, in
 * seconds — the tolerance Calendly's own verification examples use. Calendly
 * signs every delivery attempt afresh, so a retried delivery is not rejected.
 */
export const CALENDLY_WEBHOOK_TOLERANCE_SECONDS = 180

/** A hex HMAC-SHA256 digest: 32 bytes → 64 hex characters. */
const SIGNATURE_FORMAT = /^[0-9a-f]{64}$/i

/** A unix timestamp in seconds. */
const TIMESTAMP_FORMAT = /^\d{1,12}$/

/** Options for {@link verifyWebhookSignature}. */
export interface VerifyWebhookSignatureOptions {
  /**
   * How far the signature timestamp may be from now, in seconds (default
   * {@link CALENDLY_WEBHOOK_TOLERANCE_SECONDS}). Older deliveries are refused
   * as possible replays.
   */
  toleranceSeconds?: number
}

/**
 * Parses `t=<unix>,v1=<hex>[,v1=<hex>…]`.
 * @param header - The header value.
 * @returns The timestamp and every v1 signature, or `undefined` when malformed.
 */
const parseSignatureHeader = (
  header: string,
): { timestamp: string; signatures: string[] } | undefined => {
  let timestamp: string | undefined
  const signatures: string[] = []
  for (const piece of header.split(',')) {
    const separator = piece.indexOf('=')
    if (separator < 0) return undefined
    const key = piece.slice(0, separator).trim()
    const value = piece.slice(separator + 1).trim()
    if (key === 't') {
      if (timestamp !== undefined || !TIMESTAMP_FORMAT.test(value)) return undefined
      timestamp = value
    } else if (key === 'v1') {
      if (!SIGNATURE_FORMAT.test(value)) return undefined
      signatures.push(value)
    }
  }
  return timestamp !== undefined && signatures.length > 0 ? { timestamp, signatures } : undefined
}

/**
 * Verifies that a webhook request came from Calendly, recently.
 *
 * FAILS CLOSED — returns `false` (never throws, never "assume valid") when the
 * header is missing, repeated or malformed, no `v1` signature matches, or the
 * timestamp is further than the tolerance from now (a possible replay).
 * Throws only for a server-side mistake that would otherwise reject every
 * request: no signing key is configured, `rawBody` is not a string or Buffer
 * (a parsed body), or the tolerance is not a positive number.
 *
 * @param rawBody - The request body EXACTLY as received (string or Buffer). A
 *   parsed and re-serialized object has different bytes and fails valid
 *   requests — capture it with `express.raw({ type: 'application/json' })`.
 * @param signatureHeader - The `Calendly-Webhook-Signature` header value
 *   (`req.headers['calendly-webhook-signature']`).
 * @param signingKey - The subscription's signing key; defaults to
 *   `CALENDLY_WEBHOOK_SIGNING_KEY`, read on each call.
 * @param options - The replay window.
 * @returns `true` only when the signature is authentic and recent.
 * @throws {Error} A tagged config-missing error when no signing key is configured.
 * @throws {TypeError} When `rawBody` is not a string or Buffer, or the tolerance is invalid.
 */
export const verifyWebhookSignature = (
  rawBody: string | Uint8Array,
  signatureHeader: string | string[] | undefined,
  signingKey?: string,
  options: VerifyWebhookSignatureOptions = {},
): boolean => {
  const key = signingKey || process.env.CALENDLY_WEBHOOK_SIGNING_KEY
  if (!key) {
    throw configNotConfiguredError('CALENDLY_WEBHOOK_SIGNING_KEY', 'Calendly webhook verification')
  }
  const body = rawBody as unknown
  if (typeof body !== 'string' && !(body instanceof Uint8Array)) {
    throw new TypeError(
      'verifyWebhookSignature rawBody must be the raw request body (string or Buffer), not a ' +
        "parsed object — capture it with express.raw({ type: 'application/json' })",
    )
  }
  const tolerance = options.toleranceSeconds ?? CALENDLY_WEBHOOK_TOLERANCE_SECONDS
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance <= 0) {
    throw new TypeError(
      `verifyWebhookSignature toleranceSeconds must be a positive number of seconds, not ${String(tolerance)}`,
    )
  }

  // A repeated header (an array) is not a valid Calendly request.
  if (typeof signatureHeader !== 'string') return false
  const parsed = parseSignatureHeader(signatureHeader)
  if (!parsed) return false

  const expected = createHmac('sha256', key)
    .update(`${parsed.timestamp}.`, 'utf8')
    .update(typeof body === 'string' ? Buffer.from(body, 'utf8') : body)
    .digest()
  const authentic = parsed.signatures.some((signature) =>
    timingSafeEqual(expected, Buffer.from(signature, 'hex')),
  )
  if (!authentic) return false
  return Math.abs(Date.now() / 1000 - Number(parsed.timestamp)) <= tolerance
}
