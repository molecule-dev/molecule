/**
 * Mailgun Routes inbound-email provider implementation.
 *
 * Mailgun parses inbound mail upstream and POSTs the result to a configured
 * Route as `application/x-www-form-urlencoded`. Each request also carries
 * three signing fields — `timestamp`, `token`, `signature` — that this
 * module verifies via HMAC-SHA256 against the account's API key.
 *
 * Reply dispatch is composed onto the outbound `@molecule/api-emails` bond
 * (the standard `EmailTransport`); we never reimplement the SMTP path here.
 *
 * @see https://documentation.mailgun.com/en/latest/user_manual.html#routes
 *
 * @module
 */

import { Buffer } from 'node:buffer'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { sendMail } from '@molecule/api-emails'
import type {
  InboundEmail,
  InboundEmailAttachment,
  InboundEmailProvider,
  InboundEmailReply,
  InboundEmailReplyResult,
} from '@molecule/api-emails-inbound'
import { configNotConfiguredError } from '@molecule/api-secrets'

import type {
  MailgunDeliveryEvent,
  MailgunInboundOptions,
  MailgunMultipartAttachment,
  MailgunMultipartPayload,
  MailgunSignatureFields,
} from './types.js'
import {
  DEFAULT_REPLAY_WINDOW_SECONDS,
  parseFormBody,
  parseMailgunMessageHeaders,
  splitAddressList,
  splitReferences,
  unwrapMessageId,
} from './utilities.js'

/**
 * Reads the Mailgun webhook signing key from explicit options or the environment,
 * preferring `options.signingKey`, then `MAILGUN_WEBHOOK_SIGNING_KEY`, then
 * `MAILGUN_API_KEY`. Throws a tagged configuration error (without revealing any
 * value) when none is set.
 *
 * @param options - Optional explicit signing key override.
 * @returns The Mailgun webhook signing key string.
 */
const getSigningKey = (options?: MailgunInboundOptions): string => {
  const signingKey =
    options?.signingKey || process.env.MAILGUN_WEBHOOK_SIGNING_KEY || process.env.MAILGUN_API_KEY
  if (!signingKey) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured', with the
    // registered definition's description + setup URL (see classifyTaggedError).
    throw configNotConfiguredError('MAILGUN_API_KEY', 'inbound email')
  }
  return signingKey
}

/**
 * Reads the configured replay window (seconds) for inbound webhooks. Falls
 * back to {@link DEFAULT_REPLAY_WINDOW_SECONDS} when unset or invalid.
 *
 * @param options - Optional explicit replay window override.
 * @returns The replay window in seconds.
 */
const getReplayWindowSeconds = (options?: MailgunInboundOptions): number => {
  if (
    options?.replayWindowSeconds !== undefined &&
    Number.isFinite(options.replayWindowSeconds) &&
    options.replayWindowSeconds > 0
  ) {
    return options.replayWindowSeconds
  }
  const raw = process.env.MAILGUN_INBOUND_REPLAY_WINDOW_SECONDS
  if (!raw) return DEFAULT_REPLAY_WINDOW_SECONDS
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_REPLAY_WINDOW_SECONDS
}

/**
 * Constant-time comparison of two equal-length hex digests.
 *
 * @param a - The first digest.
 * @param b - The second digest.
 * @returns `true` when the digests are byte-equal.
 */
const safeEqualHex = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
  } catch (_error) {
    // timingSafeEqual throws if the two Buffers have different byte lengths,
    // which cannot happen here after the length guard above. Any other failure
    // (e.g. invalid hex encoding) also means the signature is invalid.
    return false
  }
}

/**
 * Verifies a Mailgun webhook signature directly from parsed `{ timestamp, token, signature }`
 * fields — usable for multipart form webhooks (after busboy parses fields), form-urlencoded
 * webhooks, and Mailgun v3 JSON delivery event webhooks (`body.signature`).
 *
 * Computes `HMAC-SHA256(key=signingKey, msg=timestamp + token)` in constant time and rejects
 * timestamps outside the replay window.
 *
 * @param fields - The `timestamp`, `token`, and `signature` fields from Mailgun.
 * @param options - Optional explicit signing key and replay window overrides.
 * @returns `true` when the signature is valid and fresh; `false` otherwise.
 * @throws {Error} The tagged `config.notConfigured` error when no signing key is configured.
 */
export const verifySignatureFields = (
  fields: MailgunSignatureFields | null | undefined,
  options?: MailgunInboundOptions,
): boolean => {
  // Deliberately NOT caught here: an unconfigured key is a server
  // misconfiguration, not "signature invalid," and must propagate as the
  // tagged config error so the caller (the API error middleware) can 503
  // instead of silently 401ing every webhook.
  const signingKey = getSigningKey(options)

  if (!fields) return false
  const timestamp =
    typeof fields.timestamp === 'number'
      ? String(fields.timestamp)
      : typeof fields.timestamp === 'string'
        ? fields.timestamp
        : undefined
  const token = typeof fields.token === 'string' ? fields.token : undefined
  const signature = typeof fields.signature === 'string' ? fields.signature : undefined

  if (!timestamp || !token || !signature) return false

  // Reject stale timestamps to defend against replay (Mailgun tokens are
  // single-use, but the time bound is belt-and-suspenders).
  const ts = Number.parseInt(timestamp, 10)
  if (!Number.isFinite(ts)) return false
  const nowSeconds = Math.floor(Date.now() / 1000)
  if (Math.abs(nowSeconds - ts) > getReplayWindowSeconds(options)) return false

  const expected = createHmac('sha256', signingKey)
    .update(timestamp + token)
    .digest('hex')

  return safeEqualHex(expected, signature.toLowerCase())
}

/**
 * Verifies a Mailgun inbound webhook signature. Mailgun computes the
 * signature as `HMAC-SHA256(key=api_key, msg=timestamp + token)`, where
 * `+` is string concatenation (no separator). Implementations MUST be
 * constant-time and MUST reject stale timestamps.
 *
 * The `body` parameter is the raw form-encoded body that carries the
 * signing fields. Header-only signing schemes are not supported by Mailgun
 * Routes.
 *
 * Distinguishes SERVER MISCONFIGURATION from a genuinely invalid webhook:
 * when neither `MAILGUN_WEBHOOK_SIGNING_KEY` nor `MAILGUN_API_KEY` is set,
 * this THROWS the tagged `config.notConfigured` error (mapped by the API
 * error middleware to a clean 503) instead of returning `false`. Stale
 * timestamps, missing signing fields, and a tampered signature all still
 * resolve to `false` (401) — those ARE the "this request is not from
 * Mailgun" class. Collapsing every failure mode into the same `false` made
 * a misconfigured server indistinguishable from active forgery, with no
 * trace either way (see
 * integration-audit-findings.md → [email] ambiguous-failure).
 *
 * @param _headers - HTTP headers (unused — Mailgun signs via form fields).
 * @param body - Raw HTTP request body (form-encoded).
 * @param options - Optional explicit signing key and replay window overrides.
 * @returns `true` when the signature verifies and the timestamp is fresh;
 *   `false` for a malformed/stale/forged webhook.
 * @throws {Error} The tagged `config.notConfigured` error when neither
 *   `MAILGUN_WEBHOOK_SIGNING_KEY` nor `MAILGUN_API_KEY` is set — a caller
 *   MUST NOT treat this as `false` (that would 401-with-no-trace every
 *   inbound webhook instead of surfacing the actionable 503).
 */
export const verifySignature = async (
  _headers: Record<string, string | string[] | undefined>,
  body: Buffer | string,
  options?: MailgunInboundOptions,
): Promise<boolean> => {
  const fields = parseFormBody(body)
  return verifySignatureFields(fields, options)
}

/**
 * Builds the {@link InboundEmailAttachment} list from Mailgun's
 * form-encoded `attachment-N` and `attachment-count` fields.
 *
 * Mailgun in form-only mode encodes each attachment as JSON in the
 * `attachment-N` field (`{"name","content-type","size","content"}`), where
 * `content` is the base64-encoded payload. We map this onto the normalized
 * shape and skip any entry that fails to parse.
 *
 * @param fields - Parsed form fields.
 * @returns Array of attachments (empty when none are present).
 */
const parseFormAttachments = (fields: Record<string, string>): InboundEmailAttachment[] => {
  const out: InboundEmailAttachment[] = []
  const countRaw = fields['attachment-count']
  const count = Number.parseInt(countRaw ?? '0', 10)
  if (!Number.isFinite(count) || count <= 0) return out

  for (let i = 1; i <= count; i += 1) {
    const raw = fields[`attachment-${String(i)}`]
    if (!raw) continue

    let parsed: Record<string, unknown> | undefined
    try {
      const candidate = JSON.parse(raw)
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>
      }
    } catch (_error) {
      // Mailgun sent a malformed attachment JSON field — skip this entry rather
      // than aborting the whole parse; other attachments and the email body are
      // still valid.
      continue
    }
    if (!parsed) continue

    const name = typeof parsed.name === 'string' ? parsed.name : `attachment-${String(i)}`
    const contentType =
      typeof parsed['content-type'] === 'string'
        ? (parsed['content-type'] as string)
        : 'application/octet-stream'
    const sizeRaw = parsed.size
    const sizeBytes = typeof sizeRaw === 'number' ? sizeRaw : undefined
    const contentRaw = parsed.content
    const contentBase64 =
      typeof contentRaw === 'string'
        ? // Mailgun documents the `content` as already base64-encoded.
          contentRaw
        : ''
    const contentId =
      typeof parsed['content-id'] === 'string' ? (parsed['content-id'] as string) : undefined

    const attachment: InboundEmailAttachment = {
      name,
      contentType,
      contentBase64,
    }
    if (sizeBytes !== undefined) attachment.sizeBytes = sizeBytes
    if (contentId !== undefined) attachment.contentId = contentId
    out.push(attachment)
  }

  return out
}

/**
 * Derives a stable fallback identifier for an inbound email that has no
 * `Message-Id` (some senders omit it). Hashes the sender, the ORIGINAL
 * message's `Date` header, and the subject — deliberately NOT the webhook
 * delivery `timestamp`/`token` fields, which Mailgun regenerates on every
 * retry of the SAME message. A retry-stable input keeps retries of an
 * id-less message hashing to the same id, so the core contract's "used for
 * deduplication when the same webhook is retried" still holds (see
 * integration-audit-findings.md → [email] doc-drift).
 *
 * @param from - The normalized sender address.
 * @param dateHeader - The original message's `Date` header, if present in
 *   `message-headers` (absent for form-only, non-MIME deliveries).
 * @param subject - The normalized subject line.
 * @returns A `mailgun-`-prefixed, deterministic fallback id.
 */
const deriveStableFallbackId = (
  from: string,
  dateHeader: string | undefined,
  subject: string,
): string => {
  const digest = createHash('sha256')
    .update(`${from}\0${dateHeader ?? ''}\0${subject}`)
    .digest('hex')
  return `mailgun-${digest.slice(0, 32)}`
}

/**
 * Detects whether a pre-parsed body is a {@link MailgunMultipartPayload}
 * (`{ fields: Record<string, unknown>, files?: MailgunMultipartAttachment[] }`).
 *
 * @param body - Candidate payload.
 * @returns `true` if `body` is a multipart payload wrapper.
 */
const isMultipartPayload = (body: unknown): body is MailgunMultipartPayload => {
  if (!body || typeof body !== 'object' || Buffer.isBuffer(body) || Array.isArray(body)) {
    return false
  }
  const record = body as Record<string, unknown>
  return (
    typeof record.fields === 'object' &&
    record.fields !== null &&
    !Array.isArray(record.fields) &&
    (record.files === undefined || Array.isArray(record.files))
  )
}

/**
 * Normalizes pre-parsed multipart attachment parts into {@link InboundEmailAttachment}s.
 *
 * @param files - Parsed binary file parts.
 * @returns Normalized attachment list.
 */
const parseMultipartAttachments = (
  files: readonly MailgunMultipartAttachment[],
): InboundEmailAttachment[] =>
  files.map((file, index) => {
    const rawBuffer = file.buffer ?? file.content
    const contentBase64 =
      rawBuffer !== undefined ? rawBuffer.toString('base64') : (file.contentBase64 ?? '')
    const sizeBytes =
      typeof file.size === 'number'
        ? file.size
        : rawBuffer !== undefined
          ? rawBuffer.byteLength
          : undefined
    const attachment: InboundEmailAttachment = {
      name: file.filename ?? file.originalname ?? file.name ?? `attachment-${String(index + 1)}`,
      contentType: file.mimeType ?? file.mimetype ?? file.contentType ?? 'application/octet-stream',
      contentBase64,
    }
    if (sizeBytes !== undefined) attachment.sizeBytes = sizeBytes
    if (file.contentId !== undefined) attachment.contentId = file.contentId
    return attachment
  })

/**
 * Parses a Mailgun Routes inbound webhook payload into a normalized
 * {@link InboundEmail}.
 *
 * Accepts:
 * - raw `application/x-www-form-urlencoded` `Buffer` or `string`
 * - a flat pre-parsed fields object (`Record<string, unknown>`)
 * - a pre-parsed multipart payload `{ fields, files }` (for example from a
 *   multipart body parser when Mailgun delivers binary `attachment-N` parts)
 *
 * When `Message-Id` is absent, `id` falls back to
 * {@link deriveStableFallbackId} rather than the per-request signing
 * `token` — see that function's docs for why.
 *
 * @param _headers - HTTP headers (unused — Mailgun puts everything in the body).
 * @param body - The raw form-encoded body, a flat fields object, or `{ fields, files }`.
 * @returns The normalized inbound email.
 */
export const parseWebhookPayload = async (
  _headers: Record<string, string | string[] | undefined>,
  body: Buffer | string | Record<string, unknown> | MailgunMultipartPayload,
): Promise<InboundEmail> => {
  const multipart = isMultipartPayload(body) ? body : undefined
  const fields = parseFormBody(
    multipart ? multipart.fields : (body as Buffer | string | Record<string, unknown>),
  )

  const messageHeaders = parseMailgunMessageHeaders(fields['message-headers'])

  const messageId = unwrapMessageId(fields['Message-Id'] ?? fields['message-id'])
  const inReplyTo = unwrapMessageId(fields['In-Reply-To'] ?? fields['in-reply-to'])
  const references = splitReferences(fields.References ?? fields.references).map((ref) => {
    const unwrapped = unwrapMessageId(ref)
    return unwrapped ?? ref
  })

  const timestampRaw = fields.timestamp
  const timestampSeconds = Number.parseInt(timestampRaw ?? '', 10)
  const receivedAt = Number.isFinite(timestampSeconds)
    ? new Date(timestampSeconds * 1000)
    : new Date()

  const from = fields.From ?? fields.from ?? fields.sender ?? ''
  const subject = fields.Subject ?? fields.subject ?? ''
  const dateHeaderRaw = messageHeaders.date
  const dateHeader = Array.isArray(dateHeaderRaw) ? dateHeaderRaw[0] : dateHeaderRaw

  const email: InboundEmail = {
    id: messageId ?? deriveStableFallbackId(from, dateHeader, subject),
    from,
    to: splitAddressList(fields.To ?? fields.to ?? fields.recipient),
    subject,
    headers: messageHeaders,
    receivedAt,
  }

  const cc = splitAddressList(fields.Cc ?? fields.cc)
  if (cc.length > 0) email.cc = cc

  const textBody = fields['body-plain']
  if (textBody !== undefined) email.textBody = textBody

  const htmlBody = fields['body-html']
  if (htmlBody !== undefined) email.htmlBody = htmlBody

  const attachments = [
    ...parseFormAttachments(fields),
    ...(multipart?.files ? parseMultipartAttachments(multipart.files) : []),
  ]
  if (attachments.length > 0) email.attachments = attachments

  if (messageId) email.messageId = messageId
  if (inReplyTo) email.inReplyTo = inReplyTo
  if (references.length > 0) email.references = references

  return email
}

/**
 * Verifies and parses a Mailgun v3 JSON delivery/engagement event webhook
 * (`{ signature: { timestamp, token, signature }, 'event-data': { ... } }`).
 *
 * Returns `null` when the payload is malformed or its signature fails
 * verification (tampered, missing, or outside the replay window). Throws the
 * tagged `config.notConfigured` error when no signing key is configured.
 *
 * @param body - Parsed JSON object or JSON string/Buffer from the webhook request.
 * @param options - Optional explicit signing key and replay window overrides.
 * @returns Normalized {@link MailgunDeliveryEvent}, or `null` if invalid/forged.
 */
export const parseEventWebhook = (
  body: unknown,
  options?: MailgunInboundOptions,
): MailgunDeliveryEvent | null => {
  let payload: unknown = body
  if (typeof body === 'string' || Buffer.isBuffer(body)) {
    try {
      payload = JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : body)
    } catch (_error) {
      // Malformed JSON webhook payload — reject cleanly as unverified.
      return null
    }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    // Check signing key configuration up front so misconfigured servers still surface 503.
    getSigningKey(options)
    return null
  }
  const record = payload as Record<string, unknown>
  const sig = record.signature as MailgunSignatureFields | undefined
  if (!verifySignatureFields(sig, options)) return null

  const eventData = record['event-data']
  if (!eventData || typeof eventData !== 'object' || Array.isArray(eventData)) return null
  const data = eventData as Record<string, unknown>
  const event = typeof data.event === 'string' ? data.event : ''
  if (!event) return null

  const message =
    data.message && typeof data.message === 'object'
      ? (data.message as Record<string, unknown>)
      : undefined
  const messageHeaders =
    message?.headers && typeof message.headers === 'object'
      ? (message.headers as Record<string, unknown>)
      : undefined
  const rawMessageId =
    typeof messageHeaders?.['message-id'] === 'string'
      ? messageHeaders['message-id']
      : typeof messageHeaders?.['Message-Id'] === 'string'
        ? messageHeaders['Message-Id']
        : undefined
  const messageId = unwrapMessageId(rawMessageId)

  const deliveryStatus =
    data['delivery-status'] && typeof data['delivery-status'] === 'object'
      ? (data['delivery-status'] as Record<string, unknown>)
      : undefined

  const rawTs = data.timestamp
  const tsSeconds =
    typeof rawTs === 'number'
      ? rawTs
      : typeof rawTs === 'string'
        ? Number.parseFloat(rawTs)
        : Number.NaN
  const timestamp = Number.isFinite(tsSeconds) ? new Date(tsSeconds * 1000) : new Date()

  const normalized: MailgunDeliveryEvent = {
    event,
    timestamp,
    raw: data,
  }
  if (messageId) normalized.messageId = messageId
  if (typeof data.recipient === 'string') normalized.recipient = data.recipient
  if (typeof data.severity === 'string') normalized.severity = data.severity
  if (typeof data.reason === 'string') normalized.reason = data.reason
  if (typeof deliveryStatus?.message === 'string' && deliveryStatus.message.length > 0) {
    normalized.description = deliveryStatus.message
  } else if (
    typeof deliveryStatus?.description === 'string' &&
    deliveryStatus.description.length > 0
  ) {
    normalized.description = deliveryStatus.description
  }
  if (typeof deliveryStatus?.code === 'number') normalized.code = deliveryStatus.code

  return normalized
}

/**
 * Decodes a base64 string into a Node `Buffer`. Defined inline so the
 * provider does not pull in extra dependencies for a one-line operation.
 *
 * @param value - The base64 string.
 * @returns The decoded buffer.
 */
const base64ToBuffer = (value: string): Buffer => Buffer.from(value, 'base64')

/**
 * Dispatches an outbound reply through the bonded `@molecule/api-emails`
 * transport. Mailgun's outbound API is already exposed via
 * `@molecule/api-emails-mailgun`, so we compose rather than reimplement.
 *
 * The reply's `In-Reply-To` and `References` headers are populated from
 * the original message when present, so threading works in the recipient's
 * mail client.
 *
 * @param email - The original inbound email being replied to.
 * @param reply - The reply payload.
 * @returns The reply dispatch result.
 */
export const replyTo = async (
  email: InboundEmail,
  reply: InboundEmailReply,
): Promise<InboundEmailReplyResult> => {
  const fromAddress = reply.from ?? (email.to.length > 0 ? email.to[0] : undefined)
  if (!fromAddress) {
    throw new Error(
      'Cannot dispatch inbound reply: no `from` address was supplied and the original email has no recipient to fall back to.',
    )
  }

  const subject = reply.subject ?? `Re: ${email.subject}`

  // Build threading headers from the original message so the recipient's
  // mail client groups the reply into the existing thread. We pass them
  // alongside the normalized EmailMessage shape via a structural cast —
  // every concrete EmailTransport (nodemailer, SES, etc.) honours a
  // `headers` field, and the cast keeps the core EmailMessage type lean.
  const threadingHeaders: Record<string, string> = {}
  if (email.messageId) {
    threadingHeaders['In-Reply-To'] = `<${email.messageId}>`
    const refs = email.references ? [...email.references] : []
    refs.push(email.messageId)
    threadingHeaders.References = refs.map((id) => `<${id}>`).join(' ')
  }

  const headers: Record<string, string> = {
    ...threadingHeaders,
    ...(reply.headers ?? {}),
  }

  const message = {
    from: fromAddress,
    to: email.from,
    subject,
    ...(reply.textBody !== undefined ? { text: reply.textBody } : {}),
    ...(reply.htmlBody !== undefined ? { html: reply.htmlBody } : {}),
    ...(reply.attachments && reply.attachments.length > 0
      ? {
          attachments: reply.attachments.map((a) => ({
            filename: a.name,
            content: base64ToBuffer(a.contentBase64),
            contentType: a.contentType,
            ...(a.contentId !== undefined ? { cid: a.contentId } : {}),
          })),
        }
      : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  }

  const result = await sendMail(message as Parameters<typeof sendMail>[0])

  return {
    id: result.messageId ?? '',
  }
}

/**
 * Indicates that this provider supports outbound reply dispatch via
 * {@link replyTo}. The reply path requires the outbound
 * `@molecule/api-emails` bond to be wired with a transport — typically
 * `@molecule/api-emails-mailgun`.
 *
 * @returns Always `true`.
 */
export const supportsReply = (): boolean => true

/**
 * Creates a Mailgun Routes inbound-email provider configured with optional
 * explicit credentials (e.g. a per-route or non-env `signingKey` or custom
 * `replayWindowSeconds`).
 *
 * @param options - Optional explicit signing key and replay window overrides.
 * @returns An {@link InboundEmailProvider} instance.
 */
export const createProvider = (options?: MailgunInboundOptions): InboundEmailProvider => ({
  parseWebhookPayload,
  verifySignature: (headers, body) => verifySignature(headers, body, options),
  replyTo,
  supportsReply,
})

/**
 * The Mailgun Routes inbound-email provider implementing the
 * {@link InboundEmailProvider} interface.
 */
export const provider: InboundEmailProvider = createProvider()
