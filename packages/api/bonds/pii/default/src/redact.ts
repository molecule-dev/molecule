/**
 * The detection and string-redaction engine behind `detect()` and `redact()`.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import type {
  PiiCustomPattern,
  PiiEntityType,
  PiiMatch,
  PiiRedactedMatch,
  PiiRedactResult,
} from '@molecule/api-pii'

import { type Candidate, findCandidates } from './detectors.js'
import type { ResolvedOptions } from './options.js'
import { resolveOverlaps } from './resolve.js'

/** The tag each built-in type gets in `placeholder` and `hash` replacements. */
export const PLACEHOLDER_TAGS: Readonly<Record<PiiEntityType, string>> = {
  email: 'EMAIL',
  phone: 'PHONE',
  ssn: 'SSN',
  credit_card: 'CREDIT_CARD',
  iban: 'IBAN',
  ip_address: 'IP_ADDRESS',
  api_key: 'API_KEY',
  jwt: 'JWT',
  custom: 'CUSTOM',
}

/** Hex characters of the HMAC kept in a `hash` replacement (64 bits). */
const HASH_HEX_LENGTH = 16

/**
 * The tag for a match: the type's tag, or a custom pattern's label in upper
 * snake case (`employee id` → `EMPLOYEE_ID`).
 *
 * @param type - The entity type.
 * @param label - The custom pattern's label, if any.
 * @returns The tag, without brackets.
 */
export const placeholderTag = (type: PiiEntityType, label: string | undefined): string => {
  if (type !== 'custom' || label === undefined) return PLACEHOLDER_TAGS[type]
  const words = label
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean)
  return words.length > 0 ? words.join('_') : PLACEHOLDER_TAGS.custom
}

/** A letter or digit in any script — the characters `mask` hides. */
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u

/**
 * Masks a value: letters and digits become `*`, everything else (spaces,
 * `-`, `@`, `.`) stays. The last `preserveLast` letters/digits stay visible,
 * capped at half of them so a mask never reveals most of a value.
 *
 * @param value - The matched text.
 * @param preserveLast - Trailing letters/digits to keep.
 * @returns The masked text, the same length in characters as `value`.
 */
export const maskValue = (value: string, preserveLast: number): string => {
  const characters = Array.from(value)
  const total = characters.filter((character) => LETTER_OR_DIGIT.test(character)).length
  const keep = Math.min(preserveLast, Math.floor(total / 2))
  let seen = 0
  return characters
    .map((character) => {
      if (!LETTER_OR_DIGIT.test(character)) return character
      seen++
      return seen > total - keep ? character : '*'
    })
    .join('')
}

/**
 * Canonicalizes a value before hashing so different spellings of the same
 * identifier hash alike: emails and IPs lowercased; card, SSN and phone
 * numbers reduced to digits (a NANP number with or without its leading `1`
 * hashes the same); IBANs without spaces, uppercased.
 *
 * @param type - The entity type.
 * @param value - The matched text.
 * @returns The canonical form.
 */
const canonicalForm = (type: PiiEntityType, value: string): string => {
  switch (type) {
    case 'email':
    case 'ip_address':
      return value.toLowerCase()
    case 'credit_card':
    case 'ssn':
      return value.replace(/\D/g, '')
    case 'phone': {
      let digits = value.replace(/\D/g, '')
      if (value.trimStart().startsWith('00')) digits = digits.slice(2)
      return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits
    }
    case 'iban':
      return value.replace(/ /g, '').toUpperCase()
    default:
      return value
  }
}

/**
 * The `hash`-mode replacement: `[TAG:<first 16 hex of HMAC-SHA256>]`, keyed
 * by the salt over the tag and the value's canonical form.
 *
 * @param salt - The HMAC key.
 * @param type - The entity type.
 * @param label - The custom pattern's label, if any.
 * @param value - The matched text.
 * @returns The replacement token.
 */
export const hashReplacement = (
  salt: string,
  type: PiiEntityType,
  label: string | undefined,
  value: string,
): string => {
  const tag = placeholderTag(type, label)
  const digest = createHmac('sha256', salt)
    .update(`${tag}:${canonicalForm(type, value)}`)
    .digest('hex')
  return `[${tag}:${digest.slice(0, HASH_HEX_LENGTH)}]`
}

/**
 * The replacement text for one match under the resolved options.
 *
 * @param candidate - The resolved match.
 * @param value - The matched text.
 * @param options - Resolved options.
 * @returns The replacement.
 */
const replacementFor = (candidate: Candidate, value: string, options: ResolvedOptions): string => {
  switch (options.mode) {
    case 'mask':
      return maskValue(value, options.preserveLast)
    case 'hash':
      return hashReplacement(options.hashSalt, candidate.type, candidate.label, value)
    case 'remove':
      return ''
    default:
      return `[${placeholderTag(candidate.type, candidate.label)}]`
  }
}

/**
 * Detects and resolves PII spans in validated input.
 *
 * @param text - The text to scan.
 * @param types - Built-in types to run.
 * @param customPatterns - Caller patterns.
 * @param context - Words preceding the text (a property name), or `''`.
 * @returns Non-overlapping candidates sorted by start.
 */
const resolvedSpans = (
  text: string,
  types: ReadonlySet<PiiEntityType>,
  customPatterns: readonly PiiCustomPattern[],
  context: string,
): Candidate[] => resolveOverlaps(findCandidates(text, types, customPatterns, context))

/**
 * Finds PII in validated input.
 *
 * @param text - The text to scan.
 * @param types - Built-in types to run.
 * @param customPatterns - Caller patterns.
 * @param context - Words preceding the text (a property name), or `''`.
 * @returns Non-overlapping matches sorted by `start`.
 */
export const detectText = (
  text: string,
  types: ReadonlySet<PiiEntityType>,
  customPatterns: readonly PiiCustomPattern[],
  context: string,
): PiiMatch[] =>
  resolvedSpans(text, types, customPatterns, context).map(({ label, ...span }) =>
    label === undefined
      ? { ...span, value: text.slice(span.start, span.end) }
      : { ...span, value: text.slice(span.start, span.end), label },
  )

/**
 * Redacts validated input.
 *
 * @param text - The text to redact.
 * @param options - Resolved options.
 * @param context - Words preceding the text (a property name), or `''`.
 * @returns The redacted text and the replaced spans (indices into `text`).
 */
export const redactText = (
  text: string,
  options: ResolvedOptions,
  context: string,
): PiiRedactResult => {
  const spans = resolvedSpans(text, options.types, options.customPatterns, context)
  const pieces: string[] = []
  const matches: PiiRedactedMatch[] = []
  let cursor = 0
  for (const span of spans) {
    const replacement = replacementFor(span, text.slice(span.start, span.end), options)
    pieces.push(text.slice(cursor, span.start), replacement)
    cursor = span.end
    const { label, ...rest } = span
    matches.push(label === undefined ? { ...rest, replacement } : { ...rest, label, replacement })
  }
  pieces.push(text.slice(cursor))
  return { text: pieces.join(''), matches, redactedCount: matches.length }
}
