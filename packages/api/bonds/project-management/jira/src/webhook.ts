/**
 * Jira webhook request validation.
 *
 * When a webhook has a secret, Jira signs each request with
 * `hex(HMAC-SHA256(secret, rawBody))` and sends it as
 * `X-Hub-Signature: sha256=<hex>`. Uses ONLY `node:crypto`: `createHmac` for
 * the digest and `timingSafeEqual` for the comparison.
 *
 * @see https://developer.atlassian.com/cloud/jira/platform/webhooks/
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

/** The header Jira puts the signature in (lower-case, as Node exposes it). */
export const JIRA_SIGNATURE_HEADER = 'x-hub-signature'

/** `sha256=` followed by a hex HMAC-SHA256 digest (32 bytes → 64 hex characters). */
const SIGNATURE_FORMAT = /^sha256=([0-9a-f]{64})$/i

/**
 * Reads a single header value; a repeated header (an array) is not a valid
 * Jira request.
 * @param value - The raw header value.
 * @returns The trimmed value, or `undefined` when absent, empty or repeated.
 */
const single = (value: string | string[] | null | undefined): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

/**
 * Verifies that a webhook request came from Jira: the `X-Hub-Signature`
 * header must be `sha256=` + the hex HMAC-SHA256 of the raw body under the
 * webhook's secret.
 *
 * FAILS CLOSED — returns `false` (never throws, never "assume valid") when
 * the header is missing, repeated, uses another algorithm or is malformed,
 * or the signature does not match. Throws only for a server-side mistake
 * that would otherwise reject every request: the secret is not configured,
 * or `rawBody` is not a string or Buffer.
 *
 * @param rawBody - The request body EXACTLY as received (string or Buffer). A
 *   parsed and re-serialized object has different bytes and fails every valid
 *   request — capture it with `express.raw({ type: 'application/json' })`.
 * @param signatureHeader - The `X-Hub-Signature` header value
 *   (`req.headers['x-hub-signature']`).
 * @param secret - The webhook secret; defaults to `JIRA_WEBHOOK_SECRET`, read
 *   on each call.
 * @returns `true` only when the signature is authentic.
 * @throws {Error} A tagged config-missing error when no secret is configured.
 * @throws {TypeError} When `rawBody` is not a string or Buffer.
 */
export const verifyWebhookSignature = (
  rawBody: string | Uint8Array,
  signatureHeader: string | string[] | null | undefined,
  secret?: string,
): boolean => {
  const key = secret || process.env.JIRA_WEBHOOK_SECRET
  if (!key) {
    throw configNotConfiguredError('JIRA_WEBHOOK_SECRET', 'Jira webhook verification')
  }
  const body = rawBody as unknown
  if (typeof body !== 'string' && !(body instanceof Uint8Array)) {
    throw new TypeError(
      'verifyWebhookSignature rawBody must be the raw request body (string or Buffer), not a ' +
        "parsed object — capture it with express.raw({ type: 'application/json' })",
    )
  }

  const header = single(signatureHeader)
  const match = header === undefined ? null : SIGNATURE_FORMAT.exec(header)
  if (!match) return false

  const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body)
  const expected = createHmac('sha256', key).update(bytes).digest()
  return timingSafeEqual(expected, Buffer.from(match[1], 'hex'))
}
