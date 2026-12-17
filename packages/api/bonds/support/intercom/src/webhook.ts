/**
 * Intercom webhook signature verification.
 *
 * Intercom signs each webhook notification with the app's client secret and
 * sends the hex HMAC of the RAW body as `X-Hub-Signature: sha1=<hex>`
 * (and, where offered, `X-Hub-Signature-256: sha256=<hex>`). Uses ONLY
 * `node:crypto`: `createHmac` for the digest and `timingSafeEqual` for the
 * comparison.
 *
 * @see https://developers.intercom.com/docs/references/webhooks/webhook-models#signed-notifications
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

/** The SHA-1 signature header (lower-case, as Node exposes it). */
export const INTERCOM_SIGNATURE_HEADER = 'x-hub-signature'

/** The SHA-256 signature header (lower-case, as Node exposes it). */
export const INTERCOM_SIGNATURE_256_HEADER = 'x-hub-signature-256'

/** `sha1=` + 40 hex digits, or `sha256=` + 64 hex digits. */
const SIGNATURE_FORMAT = /^(?:sha1=([0-9a-f]{40})|sha256=([0-9a-f]{64}))$/i

/**
 * Verifies that a webhook notification came from Intercom.
 *
 * Pass the `X-Hub-Signature-256` header when the request has one, else
 * `X-Hub-Signature`; the `sha1=` / `sha256=` prefix picks the algorithm.
 *
 * FAILS CLOSED — returns `false` (never throws, never "assume valid") when
 * the header is missing, repeated or malformed, or the signature does not
 * match. Throws only for a server-side mistake that would otherwise reject
 * every request: no secret is configured, or `rawBody` is a parsed object
 * instead of the raw bytes.
 *
 * The signature covers the body only — Intercom signs no timestamp — so
 * deduplicate deliveries on the notification's `id`.
 *
 * @param rawBody - The request body EXACTLY as received (string or Buffer).
 *   A parsed and re-serialized object has different bytes and fails every
 *   valid request — capture it with `express.raw({ type: 'application/json' })`.
 * @param signatureHeader - The signature header value
 *   (`req.headers['x-hub-signature-256'] ?? req.headers['x-hub-signature']`).
 * @param secret - The app's client secret; defaults to `INTERCOM_CLIENT_SECRET`, read on each call.
 * @returns `true` only when the signature is authentic.
 * @throws {Error} A tagged config-missing error when no client secret is configured.
 * @throws {TypeError} When `rawBody` is not a string or Buffer.
 */
export const verifyWebhookSignature = (
  rawBody: string | Uint8Array,
  signatureHeader: string | string[] | undefined,
  secret?: string,
): boolean => {
  const key = secret || process.env.INTERCOM_CLIENT_SECRET
  if (!key) {
    throw configNotConfiguredError('INTERCOM_CLIENT_SECRET', 'Intercom webhook verification')
  }
  const raw = rawBody as unknown
  if (typeof raw !== 'string' && !(raw instanceof Uint8Array)) {
    throw new TypeError(
      'verifyWebhookSignature rawBody must be the raw request body (string or Buffer), not a ' +
        "parsed object — capture it with express.raw({ type: 'application/json' })",
    )
  }
  if (typeof signatureHeader !== 'string') return false
  const match = SIGNATURE_FORMAT.exec(signatureHeader.trim())
  if (!match) return false

  const [, sha1Hex, sha256Hex] = match
  const algorithm = sha1Hex ? 'sha1' : 'sha256'
  const received = Buffer.from(sha1Hex ?? sha256Hex ?? '', 'hex')
  const body = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.from(raw)
  const expected = createHmac(algorithm, key).update(body).digest()
  return expected.length === received.length && timingSafeEqual(expected, received)
}
