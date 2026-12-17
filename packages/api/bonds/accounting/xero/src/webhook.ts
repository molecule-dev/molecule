/**
 * Xero webhook signature verification.
 *
 * Xero signs each webhook delivery with
 * `base64(HMAC-SHA256(webhookKey, rawBody))` in the `x-xero-signature`
 * header. Uses ONLY `node:crypto`: `createHmac` for the digest and
 * `timingSafeEqual` for the comparison.
 *
 * @see https://developer.xero.com/documentation/guides/webhooks/configuring-your-server
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

/** The header Xero puts the signature in (lower-case, as Node exposes it). */
export const XERO_SIGNATURE_HEADER = 'x-xero-signature'

/** A base64 HMAC-SHA256 digest: 32 bytes → 43 characters plus one `=`. */
const SIGNATURE_FORMAT = /^[A-Za-z0-9+/]{43}=$/

/** One event of a Xero webhook delivery. */
export interface XeroWebhookEvent {
  /** API URL of the changed resource (fetch it for the current state). */
  resourceUrl: string
  /** Id of the changed resource (e.g. an InvoiceID). */
  resourceId: string
  /** When the change happened (ISO 8601, UTC). */
  eventDateUtc: string
  /** `'CREATE'` or `'UPDATE'`. */
  eventType: string
  /** What changed: `'INVOICE'`, `'CONTACT'`, … */
  eventCategory: string
  /** The organisation the change happened in (compare with `XERO_TENANT_ID`). */
  tenantId: string
  /** `'ORGANISATION'`. */
  tenantType: string
}

/** The JSON body of a Xero webhook delivery (parse it only AFTER verifying it). */
export interface XeroWebhookPayload {
  /** The events; empty in Xero's "intent to receive" validation deliveries. */
  events: XeroWebhookEvent[]
  /** Sequence number of the first event. */
  firstEventSequence: number
  /** Sequence number of the last event. */
  lastEventSequence: number
  /** Random text that makes every delivery's signature different. */
  entropy: string
}

/**
 * Reads a single header value; a repeated header (an array) is not a valid
 * Xero delivery.
 * @param value - The raw header value.
 * @returns The value, or `undefined` when absent, empty or repeated.
 */
const single = (value: string | string[] | undefined): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined

/**
 * Verifies that a webhook delivery came from Xero: the `x-xero-signature`
 * header must be the base64 HMAC-SHA256 of the RAW body under your webhook
 * key, compared in constant time.
 *
 * Answer Xero with an empty `200` when this returns `true` and an empty
 * `401` when it returns `false`, within 5 seconds — Xero's "intent to
 * receive" check sends deliveries with both good and bad signatures and only
 * enables the webhook when both are answered that way.
 *
 * FAILS CLOSED — returns `false` (never throws, never "assume valid") when
 * the header is missing, repeated or malformed, or the signature does not
 * match. Throws only for a server-side mistake that would otherwise reject
 * every delivery: no webhook key is configured, or `rawBody` is a parsed
 * object instead of the raw string or Buffer.
 *
 * @param rawBody - The request body EXACTLY as received (string or Buffer).
 *   A parsed and re-serialized object has different bytes and fails every
 *   valid delivery — capture it with `express.raw({ type: 'application/json' })`.
 * @param signatureHeader - The `x-xero-signature` header value (`req.headers['x-xero-signature']`).
 * @param webhookKey - The webhook signing key; defaults to `XERO_WEBHOOK_KEY`, read on each call.
 * @returns `true` only when the signature is authentic.
 * @throws {Error} A tagged config-missing error when no webhook key is configured.
 * @throws {TypeError} When `rawBody` is not a string or Buffer.
 */
export const verifyWebhookSignature = (
  rawBody: string | Uint8Array,
  signatureHeader: string | string[] | undefined,
  webhookKey?: string,
): boolean => {
  const key = webhookKey || process.env.XERO_WEBHOOK_KEY
  if (!key) throw configNotConfiguredError('XERO_WEBHOOK_KEY', 'Xero webhook verification')
  const body = rawBody as unknown
  if (typeof body !== 'string' && !(body instanceof Uint8Array)) {
    throw new TypeError(
      'verifyWebhookSignature rawBody must be the raw request body (string or Buffer), not a ' +
        "parsed object — capture it with express.raw({ type: 'application/json' })",
    )
  }

  const signature = single(signatureHeader)
  if (!signature || !SIGNATURE_FORMAT.test(signature)) return false

  const expected = createHmac('sha256', key)
    .update(typeof body === 'string' ? Buffer.from(body, 'utf8') : body)
    .digest()
  return timingSafeEqual(expected, Buffer.from(signature, 'base64'))
}
