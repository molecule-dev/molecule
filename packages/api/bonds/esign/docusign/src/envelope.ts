/**
 * Normalization of DocuSign envelopes (REST responses and Connect
 * `envelopeSummary` objects) into the core `SignatureRequest` shape.
 *
 * @module
 */

import type {
  SignatureRequest,
  SignatureRequestStatus,
  SignerStatus,
  SignerWithStatus,
} from '@molecule/api-esign'

import type { DocuSignEnvelopeRaw, DocuSignSignerRaw } from './types.js'

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 *
 * @param value - The parsed value.
 * @returns `true` for an object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reads an optional string field.
 *
 * @param record - The source object.
 * @param key - The field name.
 * @returns The string value, or `undefined` when absent or not a string.
 */
const stringField = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

/**
 * Narrows one untrusted signer entry.
 *
 * @param value - A `recipients.signers[]` entry.
 * @returns The signer fields that had the expected types.
 */
const parseSigner = (value: unknown): DocuSignSignerRaw | undefined => {
  if (!isRecord(value)) return undefined
  return {
    recipientId: stringField(value, 'recipientId'),
    email: stringField(value, 'email'),
    name: stringField(value, 'name'),
    roleName: stringField(value, 'roleName'),
    status: stringField(value, 'status'),
    signedDateTime: stringField(value, 'signedDateTime'),
    declinedDateTime: stringField(value, 'declinedDateTime'),
    routingOrder: stringField(value, 'routingOrder'),
  }
}

/**
 * Narrows an untrusted DocuSign envelope (a `GET /envelopes/{id}` response
 * or a Connect `envelopeSummary`) to the fields this bond reads.
 *
 * @param value - The parsed JSON value.
 * @returns The envelope, or `undefined` when `value` is not an object.
 */
export const parseEnvelope = (value: unknown): DocuSignEnvelopeRaw | undefined => {
  if (!isRecord(value)) return undefined
  const recipients = isRecord(value.recipients) ? value.recipients : undefined
  const signers = Array.isArray(recipients?.signers)
    ? recipients.signers.map(parseSigner).filter((s): s is DocuSignSignerRaw => s !== undefined)
    : undefined
  return {
    envelopeId: stringField(value, 'envelopeId'),
    status: stringField(value, 'status'),
    completedDateTime: stringField(value, 'completedDateTime'),
    voidedReason: stringField(value, 'voidedReason'),
    ...(signers ? { recipients: { signers } } : {}),
  }
}

/**
 * Converts a DocuSign timestamp to ISO-8601. DocuSign writes up to seven
 * fractional-second digits (`2026-01-15T18:22:33.1230000Z`), which
 * `Date.parse` does not reliably accept, so the fraction is cut to
 * milliseconds first.
 *
 * @param value - The DocuSign timestamp.
 * @returns The ISO-8601 timestamp, or `undefined` when absent or unparseable.
 */
export const toIsoTimestamp = (value: string | undefined): string | undefined => {
  if (!value) return undefined
  const trimmed = value.trim().replace(/(\.\d{3})\d+/, '$1')
  const ms = Date.parse(trimmed)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

/**
 * Whether a voided envelope was voided because it expired. DocuSign has no
 * `expired` envelope status: it voids the envelope with a reason that
 * mentions expiry.
 *
 * @param envelope - The envelope.
 * @returns `true` for an expired envelope.
 */
const isExpiredVoid = (envelope: DocuSignEnvelopeRaw): boolean =>
  /expir/i.test(envelope.voidedReason ?? '')

/**
 * Maps a DocuSign envelope status to the normalized aggregate status.
 *
 * @param envelope - The envelope.
 * @returns The aggregate signature request status.
 */
export const mapEnvelopeStatus = (envelope: DocuSignEnvelopeRaw): SignatureRequestStatus => {
  switch (envelope.status?.toLowerCase()) {
    case 'completed':
      return 'signed'
    case 'declined':
      return 'declined'
    case 'voided':
      return isExpiredVoid(envelope) ? 'expired' : 'cancelled'
    case 'deleted':
      return 'cancelled'
    case 'timedout':
      return 'expired'
    default:
      // created, sent, delivered, signed (all signed, completion pending), correct, …
      return 'awaiting_signatures'
  }
}

/**
 * Maps a DocuSign recipient status to the normalized signer status.
 *
 * @param status - The DocuSign recipient status.
 * @param aggregate - The envelope's normalized status (an unsigned signer of an expired envelope is `expired`).
 * @returns The normalized signer status.
 */
export const mapRecipientStatus = (
  status: string | undefined,
  aggregate: SignatureRequestStatus,
): SignerStatus => {
  switch (status?.toLowerCase()) {
    case 'signed':
    case 'completed':
      return 'signed'
    case 'declined':
      return 'declined'
    default:
      // created, sent, delivered, autoresponded, faxpending, …
      return aggregate === 'expired' ? 'expired' : 'pending'
  }
}

/**
 * Normalizes a DocuSign envelope into the core `SignatureRequest` shape.
 *
 * @param envelope - The envelope (see {@link parseEnvelope}).
 * @returns The normalized signature request.
 */
export const normalizeEnvelope = (envelope: DocuSignEnvelopeRaw): SignatureRequest => {
  const status = mapEnvelopeStatus(envelope)
  const signers: SignerWithStatus[] = (envelope.recipients?.signers ?? []).map((raw) => {
    const signer: SignerWithStatus = {
      name: raw.name ?? '',
      email: raw.email ?? '',
      status: mapRecipientStatus(raw.status, status),
    }
    if (raw.roleName) signer.role = raw.roleName
    const signedAt = signer.status === 'signed' ? toIsoTimestamp(raw.signedDateTime) : undefined
    if (signedAt) signer.signedAt = signedAt
    return signer
  })

  const result: SignatureRequest = { id: envelope.envelopeId ?? '', status, signers }
  if (status === 'signed') {
    const signedAt =
      toIsoTimestamp(envelope.completedDateTime) ??
      signers
        .map((s) => s.signedAt)
        .filter((v): v is string => typeof v === 'string')
        .sort()
        .pop()
    if (signedAt) result.signedAt = signedAt
  }
  return result
}
