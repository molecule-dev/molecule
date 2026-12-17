/**
 * Telnyx webhook verification.
 *
 * Telnyx signs every webhook with Ed25519: the `telnyx-signature-ed25519`
 * header is the base64 signature of `"<telnyx-timestamp>|<raw body>"`, made
 * with the account's key pair whose public half is in Mission Control →
 * Keys & Credentials → Public Key (`TELNYX_PUBLIC_KEY`). Verification uses
 * Node's built-in `node:crypto` only.
 *
 * @module
 */

import { createPublicKey, type KeyObject, verify } from 'node:crypto'

// Side-effect import: registers TELNYX_PUBLIC_KEY's definition so a missing
// key produces the actionable config error even when only webhook.js is imported.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import { isRecord, parseJson, toSMSStatus, toTelnyxMessage } from './message.js'
import type {
  TelnyxWebhookEvent,
  TelnyxWebhookHeaders,
  VerifyTelnyxWebhookOptions,
} from './types.js'

/** Header carrying the base64 Ed25519 signature. */
export const TELNYX_SIGNATURE_HEADER = 'telnyx-signature-ed25519'

/** Header carrying the signed Unix timestamp, in seconds. */
export const TELNYX_TIMESTAMP_HEADER = 'telnyx-timestamp'

/** Default maximum age (and clock skew) of a webhook timestamp, in seconds. */
export const TELNYX_WEBHOOK_TOLERANCE_SECONDS = 300

/** SubjectPublicKeyInfo DER header for a raw 32-byte Ed25519 key (RFC 8410). */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

/** Strict base64 (standard alphabet, optional padding). */
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

/**
 * A webhook that failed verification or is not a Telnyx event. Tagged with
 * `statusCode: 400` and an `errorKey` so molecule's error middleware answers
 * a forged or malformed request with 400 instead of a 500.
 */
export class TelnyxWebhookError extends Error {
  /** HTTP status the API middleware answers with. */
  readonly statusCode = 400
  /** Machine-readable reason: `webhook.invalidSignature` or `webhook.invalidPayload`. */
  readonly errorKey: 'webhook.invalidSignature' | 'webhook.invalidPayload'

  /**
   * Builds the error.
   *
   * @param reason - What was wrong with the webhook.
   * @param errorKey - The machine-readable reason.
   */
  constructor(reason: string, errorKey: 'webhook.invalidSignature' | 'webhook.invalidPayload') {
    super(`Telnyx webhook rejected: ${reason}`)
    this.name = 'TelnyxWebhookError'
    this.errorKey = errorKey
  }
}

/**
 * Reads one header case-insensitively from either header shape. A repeated
 * header is ambiguous and reads as absent.
 *
 * @param headers - The request headers.
 * @param name - The lowercase header name.
 * @returns The header value, or `undefined`.
 */
const readHeader = (headers: TelnyxWebhookHeaders, name: string): string | undefined => {
  if (headers instanceof Headers) return headers.get(name) ?? undefined
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue
    if (Array.isArray(value)) return value.length === 1 ? value[0] : undefined
    return value
  }
  return undefined
}

/**
 * Turns the configured base64 public key into a key object.
 *
 * @param publicKey - The base64 raw Ed25519 public key.
 * @returns The Node key object.
 * @throws {Error} When the key is not 32 bytes of base64.
 */
const toPublicKey = (publicKey: string): KeyObject => {
  const trimmed = publicKey.trim()
  const raw = Buffer.from(trimmed, 'base64')
  if (!BASE64.test(trimmed) || raw.length !== 32) {
    throw new Error(
      'TELNYX_PUBLIC_KEY must be the base64 Ed25519 public key shown in the Telnyx Mission Control ' +
        'portal under Keys & Credentials → Public Key (32 bytes once decoded).',
    )
  }
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  })
}

/**
 * Converts the raw body to bytes, refusing an already-parsed object: the
 * signature covers the exact bytes Telnyx sent, which `JSON.parse` →
 * `JSON.stringify` does not reproduce.
 *
 * @param rawBody - The raw request body.
 * @returns The body bytes.
 * @throws {TypeError} When the body is not a string or byte array.
 */
const toBodyBytes = (rawBody: unknown): Buffer => {
  if (typeof rawBody === 'string') return Buffer.from(rawBody, 'utf8')
  if (rawBody instanceof Uint8Array) {
    return Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength)
  }
  throw new TypeError(
    'Telnyx webhook verification needs the RAW request body (a string or Buffer, e.g. req.rawBody), ' +
      'not the parsed JSON object — the signature covers the exact bytes Telnyx sent.',
  )
}

/**
 * Checks a Telnyx webhook's Ed25519 signature and timestamp.
 *
 * Returns `false` for a missing, malformed, stale (older or further in the
 * future than `toleranceSeconds`) or non-matching signature. Fails closed:
 * with no public key configured it throws the tagged `config.notConfigured`
 * error instead of accepting unverified requests.
 *
 * @param rawBody - The raw request body (string or Buffer), exactly as received.
 * @param headers - The request headers.
 * @param options - Public key, tolerance and clock overrides.
 * @returns `true` when the signature is valid and fresh.
 * @throws {Error} When no public key is configured, or the configured key is malformed.
 * @throws {TypeError} When `rawBody` is not a string or byte array.
 * @throws {RangeError} When `options.toleranceSeconds` is negative or not finite.
 */
export function verifyWebhookSignature(
  rawBody: string | Uint8Array,
  headers: TelnyxWebhookHeaders,
  options: VerifyTelnyxWebhookOptions = {},
): boolean {
  const body = toBodyBytes(rawBody)
  const publicKey = options.publicKey || process.env.TELNYX_PUBLIC_KEY
  if (!publicKey) {
    throw configNotConfiguredError('TELNYX_PUBLIC_KEY', 'Telnyx webhook verification')
  }
  const key = toPublicKey(publicKey)
  const tolerance = options.toleranceSeconds ?? TELNYX_WEBHOOK_TOLERANCE_SECONDS
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new RangeError('toleranceSeconds must be a non-negative number of seconds.')
  }

  const signature = readHeader(headers, TELNYX_SIGNATURE_HEADER)?.trim()
  const timestamp = readHeader(headers, TELNYX_TIMESTAMP_HEADER)?.trim()
  if (!signature || !timestamp || !/^\d{1,12}$/.test(timestamp) || !BASE64.test(signature)) {
    return false
  }

  const now = options.now ?? Date.now()
  const nowSeconds = Math.floor((now instanceof Date ? now.getTime() : now) / 1000)
  if (Math.abs(nowSeconds - Number(timestamp)) > tolerance) return false

  const signatureBytes = Buffer.from(signature, 'base64')
  if (signatureBytes.length !== 64) return false

  const signed = Buffer.concat([Buffer.from(`${timestamp}|`, 'utf8'), body])
  return verify(null, signed, key, signatureBytes)
}

/**
 * Verifies a Telnyx webhook and parses it into a typed event. For an
 * outbound `message.sent` / `message.finalized` event, `status` carries the
 * core `SMSStatus` (the same shape `getStatus()` returns).
 *
 * @param rawBody - The raw request body (string or Buffer), exactly as received.
 * @param headers - The request headers.
 * @param options - Public key, tolerance and clock overrides.
 * @returns The verified event.
 * @throws {TelnyxWebhookError} When the signature is invalid or stale, or the body is not a Telnyx event.
 * @throws {Error} When no public key is configured, or the configured key is malformed.
 */
export function parseWebhookEvent(
  rawBody: string | Uint8Array,
  headers: TelnyxWebhookHeaders,
  options: VerifyTelnyxWebhookOptions = {},
): TelnyxWebhookEvent {
  if (!verifyWebhookSignature(rawBody, headers, options)) {
    throw new TelnyxWebhookError(
      `the ${TELNYX_SIGNATURE_HEADER} / ${TELNYX_TIMESTAMP_HEADER} headers are missing, stale or do not match TELNYX_PUBLIC_KEY`,
      'webhook.invalidSignature',
    )
  }

  const parsed = parseJson(toBodyBytes(rawBody).toString('utf8'))
  const data = isRecord(parsed) ? parsed.data : undefined
  if (
    !isRecord(parsed) ||
    !isRecord(data) ||
    typeof data.id !== 'string' ||
    typeof data.event_type !== 'string'
  ) {
    throw new TelnyxWebhookError(
      'the body is not a Telnyx event ({ data: { id, event_type, payload } })',
      'webhook.invalidPayload',
    )
  }

  const event: TelnyxWebhookEvent = { id: data.id, eventType: data.event_type, body: parsed }
  if (typeof data.occurred_at === 'string') event.occurredAt = data.occurred_at
  const message = data.event_type.startsWith('message.') ? toTelnyxMessage(data.payload) : undefined
  if (message) {
    event.message = message
    if (message.direction !== 'inbound') event.status = toSMSStatus(message)
  }
  return event
}
