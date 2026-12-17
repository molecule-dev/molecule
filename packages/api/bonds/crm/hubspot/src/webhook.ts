/**
 * HubSpot webhook request validation (signature v3).
 *
 * HubSpot signs each webhook request with
 * `base64(HMAC-SHA256(clientSecret, method + uri + rawBody + timestamp))` in
 * `X-HubSpot-Signature-v3`, and sends the signing time (Unix milliseconds) in
 * `X-HubSpot-Request-Timestamp`. Uses ONLY `node:crypto`: `createHmac` for
 * the digest and `timingSafeEqual` for the comparison.
 *
 * @see https://developers.hubspot.com/docs/api/webhooks/validating-requests
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

/** The header HubSpot puts the v3 signature in (lower-case, as Node exposes it). */
export const HUBSPOT_SIGNATURE_HEADER = 'x-hubspot-signature-v3'

/** The header HubSpot puts the signing time (Unix milliseconds) in. */
export const HUBSPOT_TIMESTAMP_HEADER = 'x-hubspot-request-timestamp'

/** How old a signed request may be before it is rejected as a replay, in milliseconds. */
export const HUBSPOT_WEBHOOK_TOLERANCE_MS = 5 * 60 * 1000

/** A base64 HMAC-SHA256 digest: 32 bytes → 43 characters plus one `=`. */
const SIGNATURE_FORMAT = /^[A-Za-z0-9+/]{43}=$/

/**
 * The percent-encoded characters HubSpot decodes in the request URI before
 * signing it (and nothing else).
 */
const DECODED_URI_ESCAPES = /%(3A|2F|3F|40|21|24|27|28|29|2A|2C|3B)/gi

/** Parameters for {@link verifyWebhookSignature}. */
export interface HubSpotWebhookVerifyParams {
  /** The request's HTTP method (e.g. `'POST'`); compared upper-case. */
  method: string
  /**
   * The FULL URL HubSpot called — scheme, host, path and query string — e.g.
   * `'https://api.example.com/webhooks/hubspot'`. Use the URL registered in
   * HubSpot plus the request's query string; never `req.originalUrl` alone
   * (a path), and never `req.protocol` behind a TLS-terminating proxy (it
   * reads `http`).
   */
  url: string
  /**
   * The request body EXACTLY as received (string or Buffer). A parsed and
   * re-serialized object has different bytes and fails every valid request
   * — capture the raw body (`express.raw({ type: 'application/json' })` or a
   * `rawBody` from the json parser's `verify` hook).
   */
  rawBody: string | Uint8Array
  /** The `X-HubSpot-Signature-v3` header value (`req.headers['x-hubspot-signature-v3']`). */
  signature: string | string[] | undefined
  /** The `X-HubSpot-Request-Timestamp` header value (`req.headers['x-hubspot-request-timestamp']`). */
  timestamp: string | string[] | undefined
  /** The app's client secret; defaults to `HUBSPOT_CLIENT_SECRET`, read on each call. */
  clientSecret?: string
  /** Current time in Unix milliseconds; injectable for tests. Defaults to `Date.now()`. */
  now?: number
}

/**
 * Reads a single header value; a repeated header (an array) is not a valid
 * HubSpot request.
 * @param value - The raw header value.
 * @returns The value, or `undefined` when absent, empty or repeated.
 */
const single = (value: string | string[] | undefined): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined

/**
 * Verifies that a webhook request came from HubSpot (signature v3) within
 * the last five minutes.
 *
 * FAILS CLOSED — returns `false` (never throws, never "assume valid") when a
 * header is missing, repeated or malformed, the signature does not match, or
 * the timestamp is more than five minutes from now. Throws only for a
 * server-side mistake that would otherwise reject every request: the client
 * secret is not configured, `url` is not an absolute URL, or `rawBody` is
 * not a string or Buffer.
 *
 * @param params - The request's method, full URL, raw body and the two headers.
 * @returns `true` only when the signature is authentic and fresh.
 * @throws {Error} A tagged config-missing error when no client secret is configured.
 * @throws {TypeError} When `url` is not an absolute http(s) URL or `rawBody` is not a string or Buffer.
 */
export const verifyWebhookSignature = (params: HubSpotWebhookVerifyParams): boolean => {
  const secret = params.clientSecret || process.env.HUBSPOT_CLIENT_SECRET
  if (!secret) {
    throw configNotConfiguredError('HUBSPOT_CLIENT_SECRET', 'HubSpot webhook verification')
  }
  if (typeof params.url !== 'string' || !/^https?:\/\//i.test(params.url)) {
    throw new TypeError(
      'verifyWebhookSignature url must be the full URL HubSpot called (https://host/path?query), ' +
        'not a path such as req.originalUrl',
    )
  }
  const rawBody = params.rawBody as unknown
  if (typeof rawBody !== 'string' && !(rawBody instanceof Uint8Array)) {
    throw new TypeError(
      'verifyWebhookSignature rawBody must be the raw request body (string or Buffer), not a ' +
        "parsed object — capture it with express.raw({ type: 'application/json' })",
    )
  }

  const signature = single(params.signature)
  const timestamp = single(params.timestamp)
  if (
    !signature ||
    !timestamp ||
    !SIGNATURE_FORMAT.test(signature) ||
    !/^\d{1,16}$/.test(timestamp)
  ) {
    return false
  }

  const uri = params.url.replace(DECODED_URI_ESCAPES, (escape) => decodeURIComponent(escape))
  const body = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : Buffer.from(rawBody)
  const expected = createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${params.method.toUpperCase()}${uri}`, 'utf8'), body]))
    .update(timestamp, 'utf8')
    .digest()
  if (!timingSafeEqual(expected, Buffer.from(signature, 'base64'))) return false

  // Freshness is checked only AFTER the digest matches, so an unauthenticated
  // caller cannot use the timestamp check to probe anything.
  const now = params.now ?? Date.now()
  return Math.abs(now - Number(timestamp)) <= HUBSPOT_WEBHOOK_TOLERANCE_MS
}
