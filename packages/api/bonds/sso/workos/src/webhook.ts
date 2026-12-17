/**
 * WorkOS webhook signature verification.
 *
 * WorkOS signs each webhook with the endpoint's secret and sends
 * `WorkOS-Signature: t=<issued_ms>, v1=<hex>`, where `v1` is the hex
 * HMAC-SHA256 of `${t}.${rawBody}`. Uses ONLY Node's `node:crypto`
 * (`createHmac` + `timingSafeEqual`), so a valid signature cannot be
 * recovered byte by byte from response timing.
 *
 * @see https://workos.com/docs/events/data-syncing/webhooks
 *
 * @module
 */

import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when webhook.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import type {
  CreateWebhookSignatureHeaderParams,
  ParsedWorkOSSignature,
  VerifyWebhookSignatureParams,
} from './types.js'

/** The (lowercase, as Node exposes it) header WorkOS puts its webhook signature in. */
export const WORKOS_SIGNATURE_HEADER = 'workos-signature'

/**
 * Default largest accepted age (or clock skew) of a signed webhook, in
 * milliseconds: three minutes, the WorkOS SDKs' default.
 */
export const WORKOS_WEBHOOK_TOLERANCE_MS = 180_000

/** A hex-encoded SHA-256 digest. */
const HEX_SHA256 = /^[0-9a-f]{64}$/i

/** A millisecond timestamp: digits only, at most 16 of them (a safe integer). */
const TIMESTAMP_MS = /^\d{1,16}$/

/**
 * Resolves the signing secret: the explicit one, else `WORKOS_WEBHOOK_SECRET`
 * read now.
 * @param secret - An explicit secret, if the caller passed one.
 * @returns The secret.
 * @throws {Error} A tagged config-missing error (503) when neither is set —
 *   a server misconfiguration, deliberately not reported as "invalid".
 */
const resolveSecret = (secret: string | undefined): string => {
  const resolved = secret || process.env.WORKOS_WEBHOOK_SECRET
  if (!resolved) {
    throw configNotConfiguredError('WORKOS_WEBHOOK_SECRET', 'WorkOS webhook verification')
  }
  return resolved
}

/**
 * Converts the raw body to bytes, refusing anything that is not raw.
 * @param rawBody - The raw body as received.
 * @param caller - The public function name, for the error message.
 * @returns The body bytes.
 * @throws {TypeError} When the body is not a string or byte array (e.g. an
 *   already-parsed object).
 */
const toBytes = (rawBody: unknown, caller: string): Buffer => {
  if (typeof rawBody === 'string') return Buffer.from(rawBody, 'utf8')
  if (rawBody instanceof Uint8Array) {
    return Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength)
  }
  throw new TypeError(
    `${caller}() needs the RAW request body (a string or Buffer) exactly as received, not a ` +
      'parsed object: re-serializing changes the bytes. In Express, mount ' +
      "express.raw({ type: 'application/json' }) on the webhook route and pass req.body.",
  )
}

/**
 * Computes the v1 signature of a body.
 * @param timestamp - The `t` value exactly as it appears in the header.
 * @param body - The raw body bytes.
 * @param secret - The signing secret.
 * @returns The 32-byte HMAC-SHA256 digest.
 */
const computeSignature = (timestamp: string, body: Buffer, secret: string): Buffer =>
  createHmac('sha256', secret).update(`${timestamp}.`, 'utf8').update(body).digest()

/**
 * Parses a `WorkOS-Signature` header (`t=<ms>, v1=<hex>`; whitespace around
 * parts is ignored).
 *
 * @param header - The header value.
 * @returns The parsed parts, or `null` when the header is not a single
 *   string, lacks `t` or `v1`, repeats `t`, or `t` is not a millisecond
 *   timestamp.
 */
export const parseSignatureHeader = (header: unknown): ParsedWorkOSSignature | null => {
  if (typeof header !== 'string') return null
  let timestamp: string | undefined
  const signatures: string[] = []
  for (const segment of header.split(',')) {
    const index = segment.indexOf('=')
    if (index <= 0) continue
    const key = segment.slice(0, index).trim()
    const value = segment.slice(index + 1).trim()
    if (key === 't') {
      // Two timestamps make it ambiguous which one was signed.
      if (timestamp !== undefined) return null
      timestamp = value
    } else if (key === 'v1' && value !== '') {
      signatures.push(value)
    }
  }
  if (timestamp === undefined || !TIMESTAMP_MS.test(timestamp) || signatures.length === 0) {
    return null
  }
  return { timestamp, issuedAt: Number(timestamp), signatures }
}

/**
 * Verifies that a webhook request was signed by WorkOS and is fresh.
 *
 * FAILS CLOSED — returns `false` (never throws, never "assume valid") when the
 * header is missing, repeated or malformed, no `v1` digest equals the
 * HMAC-SHA256 of `${t}.${rawBody}`, or `t` is further than `toleranceMs` from
 * now (a replay). Freshness is checked only after a digest matched. Throws
 * only for server-side mistakes: no secret configured, a parsed (non-raw)
 * body, or an invalid `toleranceMs`.
 *
 * @param params - The raw body, the `WorkOS-Signature` header, and optional
 *   secret, tolerance and clock.
 * @returns `true` only when the signature is authentic and inside the window.
 * @throws {Error} A tagged config-missing error (503) when no secret is passed
 *   and `WORKOS_WEBHOOK_SECRET` is not set.
 * @throws {TypeError} When `rawBody` is not a string or byte array.
 * @throws {RangeError} When `toleranceMs` is not a positive finite number.
 */
export const verifyWebhookSignature = (params: VerifyWebhookSignatureParams): boolean => {
  const secret = resolveSecret(params.secret)
  const body = toBytes(params.rawBody, 'verifyWebhookSignature')
  const toleranceMs = params.toleranceMs ?? WORKOS_WEBHOOK_TOLERANCE_MS
  if (!Number.isFinite(toleranceMs) || toleranceMs <= 0) {
    throw new RangeError(
      `verifyWebhookSignature() toleranceMs must be a positive number of milliseconds; got ${toleranceMs}.`,
    )
  }

  const parsed = parseSignatureHeader(params.signatureHeader)
  if (!parsed) return false

  const expected = computeSignature(parsed.timestamp, body, secret)
  let matched = false
  for (const candidate of parsed.signatures) {
    if (!HEX_SHA256.test(candidate)) continue
    // Both sides are 32 bytes here, so timingSafeEqual cannot throw.
    if (timingSafeEqual(expected, Buffer.from(candidate, 'hex'))) matched = true
  }
  if (!matched) return false

  const now = params.now ?? Date.now()
  return Math.abs(now - parsed.issuedAt) <= toleranceMs
}

/**
 * Builds a valid `WorkOS-Signature` header for a body — for YOUR tests of a
 * webhook route (send it as the `WorkOS-Signature` header with the exact same
 * body). Never needed in production code.
 *
 * @param params - The body, and optional secret and signing time.
 * @returns The header value, `t=<ms>, v1=<hex>`.
 * @throws {Error} A tagged config-missing error (503) when no secret is passed
 *   and `WORKOS_WEBHOOK_SECRET` is not set.
 * @throws {TypeError} When `rawBody` is not a string or byte array.
 * @throws {RangeError} When `timestamp` is not a non-negative safe integer.
 */
export const createWebhookSignatureHeader = (
  params: CreateWebhookSignatureHeaderParams,
): string => {
  const secret = resolveSecret(params.secret)
  const body = toBytes(params.rawBody, 'createWebhookSignatureHeader')
  const timestamp = params.timestamp ?? Date.now()
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new RangeError(
      `createWebhookSignatureHeader() timestamp must be milliseconds since the epoch; got ${timestamp}.`,
    )
  }
  const t = String(timestamp)
  return `t=${t}, v1=${computeSignature(t, body, secret).toString('hex')}`
}
