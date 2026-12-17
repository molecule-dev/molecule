/**
 * Translation between Persona's JSON:API inquiry objects and the normalized
 * `@molecule/api-kyc` shapes.
 *
 * Internal module: not re-exported from the package barrel.
 *
 * @module
 */

import type {
  CreateKycSessionOptions,
  KycSession,
  KycSessionStatus,
  KycStatus,
  KycVerificationType,
  KycWebhookEventType,
} from '@molecule/api-kyc'

import { isRecord } from './client.js'

/** The key under which this bond stores its data in the inquiry `note`. */
const NOTE_KEY = 'molecule'

/** What this bond stores in (and reads back from) the inquiry `note`. */
export interface MoleculeInquiryNote {
  /** Caller's user id. */
  userId?: string
  /** Verification type requested at create time. */
  type?: KycVerificationType
  /** Caller-supplied session metadata. */
  metadata?: Record<string, string>
}

/** Normalized failure details for a Persona status. */
export interface FailureDetails {
  /** Provider-specific reason code (the Persona status). */
  lastErrorCode?: string
  /** Human-readable reason. */
  lastErrorReason?: string
}

/**
 * Reads a key from a Persona attributes object in any key inflection.
 * API responses are pinned to kebab-case, but webhook payloads use the
 * inflection configured on the webhook (kebab, snake or camel).
 *
 * @param record - The attributes (or meta) object.
 * @param kebabKey - The kebab-case key, e.g. `reference-id`.
 * @returns The value, or `undefined` when absent.
 */
export const readAttribute = (
  record: Record<string, unknown> | undefined,
  kebabKey: string,
): unknown => {
  if (!record) return undefined
  const snakeKey = kebabKey.replace(/-/g, '_')
  const camelKey = kebabKey.replace(/-([a-z0-9])/g, (_match, char: string) => char.toUpperCase())
  for (const key of [kebabKey, snakeKey, camelKey]) {
    if (Object.hasOwn(record, key)) return record[key]
  }
  return undefined
}

/**
 * Reads a non-empty string attribute in any key inflection.
 *
 * @param record - The attributes (or meta) object.
 * @param kebabKey - The kebab-case key.
 * @returns The string, or `undefined` when absent, empty, or not a string.
 */
export const readString = (
  record: Record<string, unknown> | undefined,
  kebabKey: string,
): string | undefined => {
  const value = readAttribute(record, kebabKey)
  return typeof value === 'string' && value ? value : undefined
}

/**
 * Reads a nested object attribute in any key inflection.
 *
 * @param record - The parent object.
 * @param kebabKey - The kebab-case key.
 * @returns The object, or `undefined` when absent or not an object.
 */
export const readRecord = (
  record: Record<string, unknown> | undefined,
  kebabKey: string,
): Record<string, unknown> | undefined => {
  const value = readAttribute(record, kebabKey)
  return isRecord(value) ? value : undefined
}

/**
 * Narrows a string to a {@link KycVerificationType}.
 *
 * @param raw - The candidate value.
 * @returns The verification type, or `undefined` for anything else.
 */
const toVerificationType = (raw: unknown): KycVerificationType | undefined =>
  raw === 'document' || raw === 'id_number' || raw === 'address' ? raw : undefined

/**
 * Serializes the data this bond keeps on an inquiry into its `note`.
 * Persona inquiries have no free-form metadata field; `note` is documented
 * as "unstructured field for your custom use".
 *
 * @param options - Caller-supplied session parameters.
 * @returns The JSON string stored as the inquiry `note`.
 */
export const encodeNote = (options: CreateKycSessionOptions): string => {
  const note: MoleculeInquiryNote = { userId: options.userId, type: options.type }
  if (options.metadata && Object.keys(options.metadata).length > 0) {
    note.metadata = { ...options.metadata }
  }
  return JSON.stringify({ [NOTE_KEY]: note })
}

/**
 * Reads this bond's data back out of an inquiry `note`. A note that is not
 * this bond's JSON (e.g. one typed in the Persona Dashboard) yields `{}`.
 *
 * @param raw - The `note` attribute value.
 * @returns The stored data; fields that fail validation are omitted.
 */
export const decodeNote = (raw: unknown): MoleculeInquiryNote => {
  if (typeof raw !== 'string' || !raw.startsWith('{')) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (_error) {
    // Intentional: a hand-written note that merely starts with "{" is not ours.
    return {}
  }
  const stored = isRecord(parsed) ? parsed[NOTE_KEY] : undefined
  if (!isRecord(stored)) return {}
  const note: MoleculeInquiryNote = {}
  if (typeof stored.userId === 'string' && stored.userId) note.userId = stored.userId
  const type = toVerificationType(stored.type)
  if (type) note.type = type
  if (isRecord(stored.metadata)) {
    const metadata: Record<string, string> = {}
    for (const [key, value] of Object.entries(stored.metadata)) {
      if (typeof value === 'string') metadata[key] = value
    }
    note.metadata = metadata
  }
  return note
}

/**
 * Maps a Persona inquiry status to the normalized {@link KycStatus}.
 *
 * | Persona                 | Normalized                                        |
 * | ----------------------- | ------------------------------------------------- |
 * | `created`, `pending`    | `pending` (not started / mid-flow)                |
 * | `completed`             | `verified` (`processing` with `requireApproval`)  |
 * | `needs_review`          | `processing`                                      |
 * | `approved`              | `verified`                                        |
 * | `failed`                | `requires_input` (start a new inquiry)            |
 * | `declined`, `expired`   | `canceled`                                        |
 * | anything else           | `pending` (never mistaken for verified)           |
 *
 * @param raw - Persona status string.
 * @param requireApproval - Whether only `approved` counts as verified.
 * @returns The normalized status.
 */
export const mapInquiryStatus = (raw: string | undefined, requireApproval: boolean): KycStatus => {
  switch (raw) {
    case 'completed':
      return requireApproval ? 'processing' : 'verified'
    case 'approved':
      return 'verified'
    case 'needs_review':
      return 'processing'
    case 'failed':
      return 'requires_input'
    case 'declined':
    case 'expired':
      return 'canceled'
    default:
      return 'pending'
  }
}

/**
 * Failure details for the Persona statuses that end an inquiry unsuccessfully.
 *
 * @param raw - Persona status string.
 * @returns `lastErrorCode` (the Persona status) and a fixed reason, or `{}`.
 */
export const failureDetails = (raw: string | undefined): FailureDetails => {
  switch (raw) {
    case 'failed':
      return {
        lastErrorCode: 'failed',
        lastErrorReason: 'The user used up the allowed verification attempts on the inquiry.',
      }
    case 'declined':
      return {
        lastErrorCode: 'declined',
        lastErrorReason: 'The inquiry was declined by a reviewer or a Persona workflow.',
      }
    case 'expired':
      return {
        lastErrorCode: 'expired',
        lastErrorReason: 'The inquiry expired before the user finished it.',
      }
    default:
      return {}
  }
}

/**
 * Maps a Persona webhook event name to the normalized event type.
 *
 * @param name - Persona event name (`data.attributes.name`).
 * @param requireApproval - Whether `inquiry.completed` is withheld.
 * @returns The normalized type and the Persona status it implies, or
 *   `undefined` for events this bond does not normalize.
 */
export const mapWebhookEvent = (
  name: string | undefined,
  requireApproval: boolean,
): { type: KycWebhookEventType; status: string } | undefined => {
  switch (name) {
    case 'inquiry.approved':
      return { type: 'verification.verified', status: 'approved' }
    case 'inquiry.completed':
      return requireApproval ? undefined : { type: 'verification.verified', status: 'completed' }
    case 'inquiry.failed':
      return { type: 'verification.requires_input', status: 'failed' }
    case 'inquiry.declined':
      return { type: 'verification.canceled', status: 'declined' }
    case 'inquiry.expired':
      return { type: 'verification.canceled', status: 'expired' }
    default:
      return undefined
  }
}

/**
 * Builds the hosted-flow URL for an inquiry.
 *
 * @param hostedFlowUrl - Hosted-flow page, e.g. `https://inquiry.withpersona.com/verify`.
 * @param inquiryId - The inquiry id.
 * @param sessionToken - Session token from `/resume`, required once the inquiry is `pending`.
 * @returns The URL to send the user to.
 */
export const buildHostedUrl = (
  hostedFlowUrl: string,
  inquiryId: string,
  sessionToken?: string,
): string => {
  const url = new URL(hostedFlowUrl)
  url.searchParams.set('inquiry-id', inquiryId)
  if (sessionToken) url.searchParams.set('session-token', sessionToken)
  return url.toString()
}

/**
 * Parses an ISO datetime attribute to epoch milliseconds.
 *
 * @param raw - The attribute value.
 * @returns Epoch milliseconds, or `undefined` when absent or unparsable.
 */
const toEpochMs = (raw: unknown): number | undefined => {
  if (typeof raw !== 'string') return undefined
  const ms = Date.parse(raw)
  return Number.isNaN(ms) ? undefined : ms
}

/** The parts of a Persona inquiry document this bond reads. */
export interface InquiryView {
  /** Inquiry id. */
  id: string
  /** Inquiry attributes. */
  attributes: Record<string, unknown>
  /** Top-level `meta` of the response, when present. */
  meta: Record<string, unknown> | undefined
}

/**
 * Extracts the inquiry from a Persona response (`{ data: { id, attributes }, meta }`).
 *
 * @param document - The parsed response object.
 * @returns The inquiry view, or `undefined` when there is no inquiry id.
 */
export const readInquiry = (document: Record<string, unknown>): InquiryView | undefined => {
  const data = isRecord(document.data) ? document.data : undefined
  const id = typeof data?.id === 'string' && data.id ? data.id : undefined
  if (!data || !id) return undefined
  return {
    id,
    attributes: isRecord(data.attributes) ? data.attributes : {},
    meta: isRecord(document.meta) ? document.meta : undefined,
  }
}

/**
 * Translates an inquiry into the normalized {@link KycSession}.
 *
 * @param inquiry - The inquiry view.
 * @param hostedFlowUrl - Hosted-flow page.
 * @param sessionToken - Session token to embed in the URL, when one was issued.
 * @returns The normalized session.
 */
export const toSession = (
  inquiry: InquiryView,
  hostedFlowUrl: string,
  sessionToken?: string,
): KycSession => {
  const session: KycSession = {
    sessionId: inquiry.id,
    url: buildHostedUrl(hostedFlowUrl, inquiry.id, sessionToken),
  }
  const expiresAt = toEpochMs(readAttribute(inquiry.attributes, 'expires-at'))
  if (expiresAt !== undefined) session.expiresAt = expiresAt
  return session
}

/**
 * Translates an inquiry into the normalized {@link KycSessionStatus}.
 *
 * @param inquiry - The inquiry view.
 * @param requireApproval - Whether only `approved` counts as verified.
 * @returns The normalized status.
 */
export const toStatus = (inquiry: InquiryView, requireApproval: boolean): KycSessionStatus => {
  const raw = readString(inquiry.attributes, 'status')
  const result: KycSessionStatus = {
    sessionId: inquiry.id,
    status: mapInquiryStatus(raw, requireApproval),
  }
  const type = decodeNote(readAttribute(inquiry.attributes, 'note')).type
  if (type) result.type = type
  return { ...result, ...failureDetails(raw) }
}
