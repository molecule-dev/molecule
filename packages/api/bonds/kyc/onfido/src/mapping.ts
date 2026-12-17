/**
 * Translation between Onfido v3.6 objects and the normalized
 * `@molecule/api-kyc` shapes: statuses, session metadata (carried as Onfido
 * tags), and webhook event types.
 *
 * Internal module: not re-exported from the package barrel.
 *
 * @module
 */

import type {
  CreateKycSessionOptions,
  KycStatus,
  KycVerificationType,
  KycWebhookEventType,
} from '@molecule/api-kyc'

import { isRecord } from './client.js'

/** Tag key carrying the caller's user id. */
export const USER_ID_TAG = 'molecule_user_id'

/** Tag key carrying the requested verification type. */
export const VERIFICATION_TYPE_TAG = 'molecule_verification_type'

/** Onfido accepts at most this many tags on a workflow run or check. */
const MAX_TAGS = 30

/** Onfido rejects a tag longer than this many characters. */
const MAX_TAG_LENGTH = 128

const VERIFICATION_TYPES: readonly KycVerificationType[] = ['document', 'id_number', 'address']

/** A normalized status plus the provider reason behind it, when there is one. */
export interface NormalizedOutcome {
  /** The normalized status. */
  status: KycStatus
  /** Provider reason code for `requires_input` / `canceled`. */
  lastErrorCode?: string
  /** Provider human-readable reason. */
  lastErrorReason?: string
}

/**
 * Reads a string field from a JSON object.
 *
 * @param source - The object to read from.
 * @param key - The field name.
 * @returns The value when it is a non-empty string, else `undefined`.
 */
export const readString = (source: unknown, key: string): string | undefined => {
  if (!isRecord(source)) return undefined
  const value = source[key]
  return typeof value === 'string' && value ? value : undefined
}

/**
 * Narrows an unknown value to a supported verification type.
 *
 * @param value - The candidate value.
 * @returns The verification type, or `undefined` when it is not one.
 */
export const toVerificationType = (value: unknown): KycVerificationType | undefined =>
  VERIFICATION_TYPES.find((type) => type === value)

/**
 * Validates the create options and encodes the user id, verification type
 * and caller metadata as Onfido `key:value` tags. The bond's own keys win
 * over metadata keys of the same name.
 *
 * @param options - The caller's create options.
 * @returns The tags to send.
 * @throws {TypeError} When `userId` is empty, `type` is unknown, a metadata key is empty or contains `:`, a tag exceeds 128 characters, or there are more than 30 tags.
 */
export const buildTags = (options: CreateKycSessionOptions): string[] => {
  if (typeof options.userId !== 'string' || !options.userId) {
    throw new TypeError('createVerificationSession requires a non-empty userId')
  }
  if (!toVerificationType(options.type)) {
    throw new TypeError(
      `createVerificationSession type must be document, id_number or address (got "${String(options.type)}")`,
    )
  }
  const entries: Record<string, string> = {}
  for (const [key, value] of Object.entries(options.metadata ?? {})) {
    if (!key || key.includes(':')) {
      throw new TypeError(
        `Onfido metadata keys must be non-empty and contain no ":" (got "${key}")`,
      )
    }
    entries[key] = String(value)
  }
  entries[USER_ID_TAG] = options.userId
  entries[VERIFICATION_TYPE_TAG] = options.type

  const tags = Object.entries(entries).map(([key, value]) => `${key}:${value}`)
  if (tags.length > MAX_TAGS) {
    throw new TypeError(
      `Onfido accepts at most ${MAX_TAGS} tags; pass at most ${MAX_TAGS - 2} metadata entries`,
    )
  }
  const tooLong = tags.find((tag) => tag.length > MAX_TAG_LENGTH)
  if (tooLong) {
    const key = tooLong.slice(0, tooLong.indexOf(':'))
    throw new TypeError(
      `Onfido tags are limited to ${MAX_TAG_LENGTH} characters; shorten the "${key}" value`,
    )
  }
  return tags
}

/**
 * Decodes `key:value` tags back into a metadata record. Tags without a key
 * (no `:` or a leading `:`) are ignored.
 *
 * @param tags - The `tags` field of an Onfido workflow run or check.
 * @returns The decoded metadata, or `undefined` when no tag decoded.
 */
export const decodeTags = (tags: unknown): Record<string, string> | undefined => {
  if (!Array.isArray(tags)) return undefined
  const metadata: Record<string, string> = {}
  let found = false
  for (const tag of tags) {
    if (typeof tag !== 'string') continue
    const separator = tag.indexOf(':')
    if (separator <= 0) continue
    metadata[tag.slice(0, separator)] = tag.slice(separator + 1)
    found = true
  }
  return found ? metadata : undefined
}

/**
 * Normalizes an Onfido Studio workflow run's `status`.
 *
 * `approved` → `verified`; `declined` and `error` → `requires_input` (start a
 * new session); `abandoned` → `canceled`; `processing`, `review` and
 * `awaiting_client_input` → `processing`; `awaiting_input` and unknown
 * values → `pending`.
 *
 * @param run - The workflow run object.
 * @returns The normalized outcome.
 */
export const normalizeWorkflowRun = (run: Record<string, unknown>): NormalizedOutcome => {
  switch (run.status) {
    case 'approved':
      return { status: 'verified' }
    case 'declined': {
      const reasons = Array.isArray(run.reasons)
        ? run.reasons.filter((reason): reason is string => typeof reason === 'string' && !!reason)
        : []
      return {
        status: 'requires_input',
        lastErrorCode: 'declined',
        lastErrorReason: reasons.length > 0 ? reasons.join(', ') : undefined,
      }
    }
    case 'error':
      return {
        status: 'requires_input',
        lastErrorCode: readString(run.error, 'type') ?? 'error',
        lastErrorReason: readString(run.error, 'message'),
      }
    case 'abandoned':
      return { status: 'canceled', lastErrorCode: 'abandoned' }
    case 'processing':
    case 'review':
    case 'awaiting_client_input':
      return { status: 'processing' }
    default:
      return { status: 'pending' }
  }
}

/**
 * Normalizes a classic Onfido check's `status` and `result`.
 *
 * `complete` + `clear` → `verified`; `complete` + `consider` →
 * `requires_input`; `withdrawn` → `canceled`; `in_progress`, `paused`,
 * `reopened` and a `complete` check without a result → `processing`;
 * `awaiting_applicant` and unknown values → `pending`.
 *
 * @param check - The check object.
 * @returns The normalized outcome.
 */
export const normalizeCheck = (check: Record<string, unknown>): NormalizedOutcome => {
  switch (check.status) {
    case 'complete':
      if (check.result === 'clear') return { status: 'verified' }
      if (check.result === 'consider') {
        return { status: 'requires_input', lastErrorCode: 'consider' }
      }
      return { status: 'processing' }
    case 'withdrawn':
      return { status: 'canceled', lastErrorCode: 'withdrawn' }
    case 'in_progress':
    case 'paused':
    case 'reopened':
      return { status: 'processing' }
    default:
      return { status: 'pending' }
  }
}

/**
 * Maps a normalized status to the webhook event type it represents.
 *
 * @param status - The normalized status.
 * @returns The event type, or `undefined` for a status that is not a decision.
 */
export const toWebhookEventType = (status: KycStatus): KycWebhookEventType | undefined => {
  if (status === 'verified') return 'verification.verified'
  if (status === 'requires_input') return 'verification.requires_input'
  if (status === 'canceled') return 'verification.canceled'
  return undefined
}

/**
 * Parses an ISO-8601 timestamp into epoch milliseconds.
 *
 * @param value - The candidate timestamp.
 * @returns Epoch milliseconds, or `undefined` when missing or unparseable.
 */
export const toEpochMillis = (value: unknown): number | undefined => {
  if (typeof value !== 'string') return undefined
  const millis = Date.parse(value)
  return Number.isFinite(millis) ? millis : undefined
}
