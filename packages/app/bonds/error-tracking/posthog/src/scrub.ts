/**
 * Credential and PII scrubbing for outgoing PostHog events.
 *
 * Two layers, applied to the finished event right before delivery:
 *
 * 1. `snapshotCredentials` from `@molecule/app-logger`, the same redactor the
 *    logger and analytics bonds use: credential-named keys (`authorization`,
 *    `cookie`, `password`, `token`, `secret`, `apiKey`, `session`, ...),
 *    credential query/fragment parameters and URL userinfo inside strings,
 *    and credential HTTP header lines. It also detaches the event from caller
 *    objects (cycles, accessors, Maps, Errors become plain data).
 * 2. Error-tracker extras the logger does not need: payment-card and
 *    national-id field names, `Bearer <token>` and raw JWTs in free text,
 *    Luhn-valid card numbers in free text, and size limits (string length,
 *    array length, key count, depth) so one huge `extra` cannot produce an
 *    undeliverable event.
 *
 * @module
 */

import { snapshotCredentials } from '@molecule/app-logger'

import type { PostHogExceptionEvent, PostHogExceptionProperties } from './types.js'

/** The marker every redacted value is replaced with. */
export const REDACTED = '[REDACTED]'

/** Longest string kept, in UTF-16 code units; the rest is cut with a marker. */
export const MAX_STRING_LENGTH = 16_384

/** Longest array kept; the rest is summarized by one marker item. */
export const MAX_ARRAY_LENGTH = 100

/** Most keys kept per object; the rest are summarized by one marker key. */
export const MAX_OBJECT_KEYS = 200

/** Deepest nesting kept below the properties root; deeper values become `[Object]` / `[Array]`. */
export const MAX_DEPTH = 10

/** Collapsed (lowercase alphanumeric) names that are sensitive wherever they appear inside a key. */
const SENSITIVE_KEY_PARTS = [
  'password',
  'passwd',
  'secret',
  'token',
  'apikey',
  'authorization',
  'cookie',
  'creditcard',
  'cardnumber',
  'ccnumber',
  'securitycode',
  'socialsecurity',
]

/** Collapsed names too short to match inside other words, so they must match exactly. */
const SENSITIVE_KEYS = new Set(['cvv', 'cvv2', 'cvc', 'cvc2', 'ccnum', 'pan', 'ssn', 'iban'])

const BEARER = /\b(Bearer)\s+[A-Za-z0-9\-._~+/]+=*/gi
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g
/** 13 to 19 digits, optionally grouped by single spaces or dashes. */
const CARD_CANDIDATE = /\b\d(?:[ -]?\d){12,18}\b/g

/**
 * Whether a key names a credential or payment / national-id value.
 *
 * @param key - The object key.
 * @returns `true` when the key's value must be redacted.
 */
export const isSensitiveKey = (key: string): boolean => {
  const collapsed = key.toLowerCase().replace(/[^a-z0-9]/g, '')
  return (
    SENSITIVE_KEYS.has(collapsed) || SENSITIVE_KEY_PARTS.some((part) => collapsed.includes(part))
  )
}

/** Luhn checksum over a digit string. */
const passesLuhn = (digits: string): boolean => {
  let sum = 0
  let double = false
  for (let index = digits.length - 1; index >= 0; index--) {
    let digit = digits.charCodeAt(index) - 48
    if (double) {
      digit *= 2
      if (digit > 9) digit -= 9
    }
    sum += digit
    double = !double
  }
  return sum % 10 === 0
}

/**
 * Card networks start with 2-6 (Mastercard 2/5, Amex/Diners 3, Visa 4, Discover 6). Requiring
 * that prefix keeps millisecond timestamps (`17...`) and most ids from looking like cards.
 */
const looksLikeCard = (candidate: string): boolean => {
  const digits = candidate.replace(/[ -]/g, '')
  return digits.length >= 13 && digits.length <= 19 && /^[2-6]/.test(digits) && passesLuhn(digits)
}

/**
 * Redacts bearer tokens, JWTs and card numbers in free text and caps its length.
 *
 * @param text - Any string from the event.
 * @returns The scrubbed, length-capped string.
 */
export const scrubText = (text: string): string => {
  const scrubbed = text
    .replace(BEARER, (_match, scheme: string) => `${scheme} ${REDACTED}`)
    .replace(JWT, REDACTED)
    .replace(CARD_CANDIDATE, (candidate) => (looksLikeCard(candidate) ? REDACTED : candidate))
  if (scrubbed.length <= MAX_STRING_LENGTH) return scrubbed
  const dropped = scrubbed.length - MAX_STRING_LENGTH
  return `${scrubbed.slice(0, MAX_STRING_LENGTH)}...[truncated ${dropped} characters]`
}

/** Define an own value without `__proto__` turning into a prototype mutation. */
const defineValue = (target: Record<string, unknown>, key: string, value: unknown): void => {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  })
}

/** Walk detached snapshot data, applying the second scrubbing layer and the size limits. */
const sanitize = (value: unknown, depth: number): unknown => {
  if (typeof value === 'string') return scrubText(value)
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'function') return '[Function]'
  if (typeof value === 'symbol') return value.toString()
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_DEPTH) return Array.isArray(value) ? '[Array]' : '[Object]'
  if (Array.isArray(value)) {
    const kept = value.slice(0, MAX_ARRAY_LENGTH).map((item: unknown) => sanitize(item, depth + 1))
    if (value.length > MAX_ARRAY_LENGTH)
      kept.push(`[${value.length - MAX_ARRAY_LENGTH} more items]`)
    return kept
  }
  const output: Record<string, unknown> = {}
  const entries = Object.entries(value)
  for (const [key, child] of entries.slice(0, MAX_OBJECT_KEYS)) {
    defineValue(output, key, isSensitiveKey(key) ? REDACTED : sanitize(child, depth + 1))
  }
  if (entries.length > MAX_OBJECT_KEYS) {
    defineValue(output, '...', `[${entries.length - MAX_OBJECT_KEYS} more keys]`)
  }
  return output
}

/**
 * Returns a detached, scrubbed copy of an event, safe to send to PostHog.
 * The properties are scrubbed. The event name, UUID, timestamp and distinct
 * id are identifiers, kept as they are: free-text scrubbing could mistake a
 * numeric id for a card number and split one person into two. The input
 * event is not modified.
 *
 * @param event - The finished event (after `beforeSend`).
 * @returns The scrubbed copy.
 */
export const scrubEvent = (event: PostHogExceptionEvent): PostHogExceptionEvent => ({
  event: event.event,
  uuid: event.uuid,
  distinct_id: String(event.distinct_id),
  timestamp: event.timestamp,
  properties: sanitize(snapshotCredentials(event.properties), 0) as PostHogExceptionProperties,
})
