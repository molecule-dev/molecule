/**
 * Mux webhook signature verification.
 *
 * Mux signs each webhook with a `Mux-Signature: t=<unix seconds>,v1=<hex>`
 * header, where `v1` is HMAC-SHA256 over `${t}.${rawBody}` keyed with the
 * endpoint's signing secret.
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

// Side-effect import: registers MUX_WEBHOOK_SECRET's definition so a missing
// secret produces an actionable "not configured" message.
import './secrets.js'

import type { StreamStatus } from '@molecule/api-media-streaming'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { MUX_WEBHOOK_TOLERANCE_SECONDS } from './constants.js'
import { MuxWebhookSignatureError } from './errors.js'
import { isRecord, parseJson } from './http.js'
import { toStreamStatus } from './playback.js'
import type { MuxAssetStatus, MuxWebhookEvent, MuxWebhookVerifyOptions } from './types.js'

/** A `v1` signature: 32 bytes as lowercase or uppercase hex. */
const V1_SIGNATURE = /^[0-9a-f]{64}$/i

/**
 * Computes the `v1` signature Mux sends for a payload — also the way to
 * play the webhook sender in tests and local end-to-end checks.
 *
 * @param timestamp - Unix seconds, as sent in `t=`.
 * @param rawBody - The exact request body bytes.
 * @param secret - The webhook signing secret.
 * @returns The lowercase hex HMAC-SHA256 signature.
 */
export const computeWebhookSignature = (
  timestamp: number | string,
  rawBody: string | Buffer,
  secret: string,
): string => createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex')

/**
 * Parses a `Mux-Signature` header into its timestamp and `v1` signatures.
 *
 * @param header - The header value.
 * @returns The timestamp and every well-formed `v1` signature.
 * @throws {MuxWebhookSignatureError} `malformed_header` when `t` or `v1` is missing.
 */
const parseSignatureHeader = (header: string): { timestamp: string; signatures: string[] } => {
  let timestamp: string | undefined
  const signatures: string[] = []
  for (const part of header.split(',')) {
    const separator = part.indexOf('=')
    if (separator === -1) continue
    const key = part.slice(0, separator).trim()
    const value = part.slice(separator + 1).trim()
    if (key === 't' && /^\d+$/.test(value)) timestamp = value
    else if (key === 'v1' && V1_SIGNATURE.test(value)) signatures.push(value.toLowerCase())
  }
  if (timestamp === undefined || signatures.length === 0) {
    throw new MuxWebhookSignatureError(
      'malformed_header',
      'Mux-Signature header must carry t=<unix seconds> and v1=<hex signature>',
    )
  }
  return { timestamp, signatures }
}

/**
 * Verifies a Mux webhook and returns its parsed event.
 *
 * Pass the RAW request body exactly as received (before any JSON parsing or
 * re-serialization) and the `Mux-Signature` header. Signatures are compared
 * in constant time, then the timestamp must be within `toleranceSeconds`.
 *
 * @param rawBody - The exact request body bytes.
 * @param signatureHeader - The `Mux-Signature` header value.
 * @param options - Secret override, tolerance and clock for tests.
 * @returns The verified event.
 * @throws {Error} `config.notConfigured` (503) when no signing secret is configured.
 * @throws {MuxWebhookSignatureError} When the header is missing or malformed, no
 *   signature matches, the timestamp is outside the tolerance, or the body is not a Mux event.
 */
export const verifyWebhookEvent = (
  rawBody: string | Buffer,
  signatureHeader: string | null | undefined,
  options: MuxWebhookVerifyOptions = {},
): MuxWebhookEvent => {
  const secret = options.secret || process.env.MUX_WEBHOOK_SECRET
  if (!secret) throw configNotConfiguredError('MUX_WEBHOOK_SECRET', 'Mux webhook verification')
  if (!signatureHeader) {
    throw new MuxWebhookSignatureError('missing_header', 'Missing Mux-Signature header')
  }
  const { timestamp, signatures } = parseSignatureHeader(signatureHeader)

  const expected = Buffer.from(computeWebhookSignature(timestamp, rawBody, secret), 'hex')
  const matches = signatures.some((signature) =>
    timingSafeEqual(Buffer.from(signature, 'hex'), expected),
  )
  if (!matches) {
    throw new MuxWebhookSignatureError(
      'signature_mismatch',
      'Mux-Signature does not match the body',
    )
  }

  const now = options.now ?? Math.floor(Date.now() / 1000)
  const tolerance = options.toleranceSeconds ?? MUX_WEBHOOK_TOLERANCE_SECONDS
  if (Math.abs(now - Number(timestamp)) > tolerance) {
    throw new MuxWebhookSignatureError(
      'timestamp_out_of_tolerance',
      `Mux-Signature timestamp is more than ${tolerance} s away from the current time`,
    )
  }

  const parsed = parseJson(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody)
  if (!isRecord(parsed) || typeof parsed.type !== 'string' || !isRecord(parsed.data)) {
    throw new MuxWebhookSignatureError('invalid_body', 'Webhook body is not a Mux event object')
  }
  const event: MuxWebhookEvent = { type: parsed.type, data: parsed.data }
  if (typeof parsed.id === 'string') event.id = parsed.id
  if (typeof parsed.created_at === 'string') event.created_at = parsed.created_at
  if (
    isRecord(parsed.object) &&
    typeof parsed.object.type === 'string' &&
    typeof parsed.object.id === 'string'
  ) {
    event.object = { type: parsed.object.type, id: parsed.object.id }
  }
  return event
}

/** Asset lifecycle events whose `data` is the asset snapshot. */
const ASSET_LIFECYCLE_EVENTS: ReadonlySet<string> = new Set([
  'video.asset.created',
  'video.asset.ready',
  'video.asset.errored',
  'video.asset.updated',
])

/**
 * Extracts the stream update carried by a verified asset lifecycle event
 * (`video.asset.created` / `ready` / `errored` / `updated`) — the asset ID
 * (your `StreamManifest.id`) and its normalized status — so a webhook handler
 * can update the stored media record.
 *
 * @param event - A verified Mux webhook event.
 * @returns `{ streamId, status }`, or `undefined` for any other event (track,
 *   static-rendition, upload, deletion …) or a snapshot without a known status.
 */
export const getWebhookStreamStatus = (
  event: MuxWebhookEvent,
): { streamId: string; status: StreamStatus } | undefined => {
  if (!ASSET_LIFECYCLE_EVENTS.has(event.type)) return undefined
  const { id, status } = event.data
  const known: readonly MuxAssetStatus[] = ['preparing', 'ready', 'errored']
  if (typeof id !== 'string' || typeof status !== 'string') return undefined
  const assetStatus = known.find((candidate) => candidate === status)
  return assetStatus ? { streamId: id, status: toStreamStatus(assetStatus) } : undefined
}
