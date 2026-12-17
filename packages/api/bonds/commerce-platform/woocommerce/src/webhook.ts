/**
 * WooCommerce webhook delivery verification.
 *
 * WooCommerce signs every webhook delivery with
 * `base64(HMAC-SHA256(secret, rawBody))` in `X-WC-Webhook-Signature`. Uses
 * ONLY `node:crypto`: `createHmac` for the digest and `timingSafeEqual` for
 * the comparison.
 *
 * @see https://woocommerce.github.io/woocommerce-rest-api-docs/#webhooks
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

/** The header WooCommerce puts the signature in (lower-case, as Node exposes it). */
export const WOOCOMMERCE_SIGNATURE_HEADER = 'x-wc-webhook-signature'

/** The header naming what happened, e.g. `order.created` or `product.updated`. */
export const WOOCOMMERCE_TOPIC_HEADER = 'x-wc-webhook-topic'

/** The header carrying the delivery's id. */
export const WOOCOMMERCE_DELIVERY_ID_HEADER = 'x-wc-webhook-delivery-id'

/** A base64 HMAC-SHA256 digest: 32 bytes → 43 characters plus one `=`. */
const SIGNATURE_FORMAT = /^[A-Za-z0-9+/]{43}=$/

/** The body of the unsigned test request WooCommerce sends when a webhook is saved. */
const PING_BODY = /^webhook_id=\d+$/

/**
 * Reads a raw request body, refusing a parsed object.
 * @param rawBody - The body as received.
 * @returns The body bytes.
 * @throws {TypeError} When `rawBody` is not a string or Buffer.
 */
const bodyBytes = (rawBody: unknown): Uint8Array => {
  if (typeof rawBody === 'string') return Buffer.from(rawBody, 'utf8')
  if (rawBody instanceof Uint8Array) return rawBody
  throw new TypeError(
    'rawBody must be the raw request body (string or Buffer), not a parsed object — capture it ' +
      'with express.raw({ type: () => true })',
  )
}

/**
 * Verifies that a webhook delivery came from WooCommerce.
 *
 * FAILS CLOSED — returns `false` (never throws, never "assume valid") when
 * the header is missing, repeated or malformed, or the signature does not
 * match. Throws only for a server-side mistake that would otherwise reject
 * every delivery: no secret is configured, or `rawBody` is a parsed object
 * instead of the raw bytes.
 *
 * WooCommerce signs no timestamp, so a captured delivery can be replayed:
 * treat the payload as a notice and re-read the record (`getOrder(String(payload.id))`)
 * before acting on it.
 *
 * @example
 * ```typescript
 * // Every content type: the save-time ping is form-encoded, deliveries are JSON.
 * // app.post('/webhooks/woocommerce', express.raw({ type: () => true }), async (req, res) => {
 * //   if (isWebhookPing(req.body)) return res.status(200).end()
 * //   if (!verifyWebhookSignature(req.body, req.headers['x-wc-webhook-signature'])) {
 * //     return res.status(401).end()
 * //   }
 * //   const payload = JSON.parse(req.body.toString('utf8'))
 * //   …
 * ```
 *
 * @param rawBody - The request body EXACTLY as received (string or Buffer).
 *   A parsed and re-serialized object has different bytes and fails every
 *   valid delivery — capture the raw body (`express.raw({ type: () => true })`).
 * @param signatureHeader - The `X-WC-Webhook-Signature` header value
 *   (`req.headers['x-wc-webhook-signature']`).
 * @param secret - The webhook's secret; defaults to `WOOCOMMERCE_WEBHOOK_SECRET`,
 *   read on each call.
 * @returns `true` only when the signature is authentic.
 * @throws {Error} A tagged config-missing error when no secret is configured.
 * @throws {TypeError} When `rawBody` is not a string or Buffer.
 */
export const verifyWebhookSignature = (
  rawBody: string | Uint8Array,
  signatureHeader: string | string[] | null | undefined,
  secret?: string,
): boolean => {
  const key = secret || process.env.WOOCOMMERCE_WEBHOOK_SECRET?.trim()
  if (!key) {
    throw configNotConfiguredError('WOOCOMMERCE_WEBHOOK_SECRET', 'WooCommerce webhook verification')
  }
  const body = bodyBytes(rawBody)

  const signature = typeof signatureHeader === 'string' ? signatureHeader.trim() : undefined
  if (!signature || !SIGNATURE_FORMAT.test(signature)) return false

  const expected = createHmac('sha256', key).update(body).digest()
  return timingSafeEqual(expected, Buffer.from(signature, 'base64'))
}

/**
 * Whether a request is the test request WooCommerce sends to a webhook's
 * delivery URL when the webhook is saved. That request is UNSIGNED (its
 * body is `webhook_id=<id>`, form-encoded) and WooCommerce reports the
 * webhook as failing unless it is answered with status 200 — answer it with
 * 200 and do nothing else. A ping carries no data to act on, so answering
 * it is safe without a signature.
 * @param rawBody - The request body exactly as received (string or Buffer).
 * @returns `true` for the save-time test request.
 * @throws {TypeError} When `rawBody` is not a string or Buffer.
 */
export const isWebhookPing = (rawBody: string | Uint8Array): boolean => {
  const body = bodyBytes(rawBody)
  return body.length <= 40 && PING_BODY.test(Buffer.from(body).toString('utf8'))
}
