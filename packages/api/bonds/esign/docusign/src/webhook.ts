/**
 * DocuSign Connect webhook verification and normalization.
 *
 * Connect signs each delivery with HMAC-SHA256 over the exact request bytes,
 * keyed by a Connect secret key, and sends the base64 digest in
 * `X-DocuSign-Signature-1` (one numbered header per active key, so a key
 * rotation sends `-1` and `-2`). The payload is the JSON (SIM) event model:
 * `{ event: 'envelope-completed', data: { envelopeId, recipientId?, envelopeSummary? } }`.
 *
 * @see https://developers.docusign.com/platform/webhooks/connect/hmac/
 * @see https://developers.docusign.com/platform/webhooks/connect/json-sim-event-model/
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when webhook.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type { EsignWebhookEvent, EsignWebhookEventType } from '@molecule/api-esign'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { parseEnvelope } from './envelope.js'
import type { DocuSignEnvelopeRaw } from './types.js'

/** Lower-cased header-name pattern of Connect's HMAC signature headers (`X-DocuSign-Signature-1`, `-2`, …). */
const SIGNATURE_HEADER = /^x-docusign-signature-\d+$/i

/**
 * A Connect delivery that failed verification: a missing or wrong
 * `X-DocuSign-Signature-N` header, or a body that is not a JSON object.
 *
 * Tagged `statusCode: 400` / `errorKey: 'esign.webhook.rejected'` because the
 * fault is in the inbound request itself, so an unhandled rejection becomes a
 * 4xx (Connect retries any non-2xx delivery) and never a state change.
 */
export class DocuSignWebhookError extends Error {
  /** HTTP status to answer the delivery with. */
  readonly statusCode = 400
  /** Machine-readable cause. */
  readonly errorKey = 'esign.webhook.rejected'

  /**
   * Builds the error.
   *
   * @param message - What was wrong with the delivery.
   */
  constructor(message: string) {
    super(message)
    this.name = 'DocuSignWebhookError'
  }
}

/**
 * Whether a value is a non-null, non-array object.
 *
 * @param value - The value.
 * @returns `true` for an object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Collects every `X-DocuSign-Signature-N` value, matching header names
 * case-insensitively (Node lower-cases them; other frameworks may not).
 *
 * @param headers - The request headers.
 * @returns The signature values, in header order.
 */
const collectSignatures = (headers: Record<string, string | string[] | undefined>): string[] =>
  Object.entries(headers)
    .filter(([name]) => SIGNATURE_HEADER.test(name))
    .flatMap(([, value]) => (Array.isArray(value) ? value : value === undefined ? [] : [value]))
    .map((value) => value.trim())
    .filter((value) => value.length > 0)

/**
 * Verifies a DocuSign Connect HMAC signature header value against the raw
 * request body, in constant time.
 *
 * @param rawBody - The request body exactly as received.
 * @param signature - One `X-DocuSign-Signature-N` header value (base64).
 * @param secret - The Connect secret key (`DOCUSIGN_WEBHOOK_SECRET`).
 * @returns `true` when the signature matches.
 */
export const verifyDocuSignSignature = (
  rawBody: string | Uint8Array,
  signature: string,
  secret: string,
): boolean => {
  const expected = createHmac('sha256', secret).update(rawBody).digest()
  const provided = Buffer.from(signature.trim(), 'base64')
  return provided.length === expected.length && timingSafeEqual(provided, expected)
}

/**
 * Maps a Connect event name to the normalized {@link EsignWebhookEventType}.
 *
 * @param event - The Connect `event` field, e.g. `envelope-completed`.
 * @param envelope - The envelope summary (tells an expiry void from a cancellation).
 * @returns The normalized event type.
 */
export const mapConnectEventType = (
  event: string | undefined,
  envelope: DocuSignEnvelopeRaw | undefined,
): EsignWebhookEventType => {
  switch (event?.toLowerCase()) {
    case 'recipient-completed':
      return 'signature_request_signed'
    case 'envelope-completed':
      return 'signature_request_all_signed'
    case 'envelope-declined':
    case 'recipient-declined':
      return 'signature_request_declined'
    case 'envelope-voided':
      return /expir/i.test(envelope?.voidedReason ?? '')
        ? 'signature_request_expired'
        : 'signature_request_cancelled'
    default:
      return 'unknown'
  }
}

/**
 * Finds the email of the signer an event refers to: the `recipientId` of a
 * `recipient-*` event, else the signer who declined a declined envelope.
 *
 * @param recipientId - `data.recipientId`, when present.
 * @param type - The normalized event type.
 * @param envelope - The envelope summary, when the Connect configuration includes it.
 * @returns The signer email, when it can be determined.
 */
const findSignerEmail = (
  recipientId: string | undefined,
  type: EsignWebhookEventType,
  envelope: DocuSignEnvelopeRaw | undefined,
): string | undefined => {
  const signers = envelope?.recipients?.signers ?? []
  const signer = recipientId
    ? signers.find((s) => s.recipientId === recipientId)
    : type === 'signature_request_declined'
      ? signers.find((s) => s.status?.toLowerCase() === 'declined')
      : undefined
  return signer?.email || undefined
}

/**
 * Turns the accepted body forms into the exact bytes Connect signed.
 *
 * @param body - The raw request body.
 * @returns The raw body bytes.
 * @throws {TypeError} When `body` is already parsed (the signed bytes are gone).
 */
const toRawBody = (body: unknown): Buffer => {
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (body instanceof Uint8Array) return Buffer.from(body)
  throw new TypeError(
    'DocuSign processWebhook needs the raw request body (a string or Buffer): Connect signs the exact bytes it sent, ' +
      'so a parsed JSON object cannot be verified. Pass req.rawBody (kept by the molecule body parser) — ' +
      'processWebhook(req.headers, req.rawBody) — or mount the route with express.raw({ type: "application/json" }) and pass req.body.',
  )
}

/**
 * Verifies and normalizes one DocuSign Connect webhook delivery.
 *
 * @param headers - The HTTP request headers.
 * @param body - The raw request body exactly as received (string or Buffer).
 * @returns The normalized event; `raw` is the parsed Connect payload.
 * @throws {DocuSignWebhookError} On a missing or invalid signature, or a non-JSON body.
 * @throws {TypeError} When `body` is a parsed object instead of the raw body.
 * @throws {Error} A tagged `config.notConfigured` error when `DOCUSIGN_WEBHOOK_SECRET` is unset.
 */
export const processConnectWebhook = (
  headers: Record<string, string | string[] | undefined>,
  body: unknown,
): EsignWebhookEvent => {
  const secret = process.env.DOCUSIGN_WEBHOOK_SECRET
  if (!secret) {
    throw configNotConfiguredError('DOCUSIGN_WEBHOOK_SECRET', 'DocuSign webhook verification')
  }
  const rawBody = toRawBody(body)

  const signatures = collectSignatures(headers)
  if (signatures.length === 0) {
    throw new DocuSignWebhookError(
      'DocuSign webhook is missing the X-DocuSign-Signature-1 header. Enable "Include HMAC Signature" on the Connect configuration.',
    )
  }
  if (!signatures.some((signature) => verifyDocuSignSignature(rawBody, signature, secret))) {
    throw new DocuSignWebhookError('DocuSign webhook signature verification failed.')
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody.toString('utf8'))
  } catch (_error) {
    // The parse error is replaced on purpose: the useful fact is the payload
    // format, which the replacement names.
    parsed = undefined
  }
  if (!isRecord(parsed)) {
    throw new DocuSignWebhookError(
      'DocuSign webhook body is not a JSON object. Set the Connect configuration data format to JSON (SIM event model).',
    )
  }

  // Read the payload as untrusted JSON; `DocuSignConnectEvent` documents its shape.
  const data: Record<string, unknown> = isRecord(parsed.data) ? parsed.data : {}
  const envelope = parseEnvelope(data.envelopeSummary)
  const event = typeof parsed.event === 'string' ? parsed.event : undefined
  const type = mapConnectEventType(event, envelope)
  const recipientId = typeof data.recipientId === 'string' ? data.recipientId : undefined
  const envelopeId =
    (typeof data.envelopeId === 'string' && data.envelopeId) || envelope?.envelopeId || ''

  const normalized: EsignWebhookEvent = { type, signatureRequestId: envelopeId, raw: parsed }
  const signerEmail = findSignerEmail(recipientId, type, envelope)
  if (signerEmail) normalized.signerEmail = signerEmail
  return normalized
}
