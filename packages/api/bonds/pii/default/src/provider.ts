/**
 * The default PII provider: `detect()`, `redact()` and `redactObject()`.
 *
 * @module
 */

import type {
  PiiDetectOptions,
  PiiMatch,
  PiiOptions,
  PiiProvider,
  PiiRedactObjectOptions,
  PiiRedactResult,
} from '@molecule/api-pii'

import {
  assertText,
  resolveCustomPatterns,
  resolveOptions,
  resolveSensitiveKeys,
  resolveTypes,
} from './options.js'
import { detectText, redactText } from './redact.js'
import { redactValue } from './redact-object.js'

/**
 * Finds PII in a string.
 *
 * @param text - The text to scan.
 * @param options - Which built-in types to detect (default: all), plus custom patterns.
 * @returns Non-overlapping matches sorted by `start`.
 * @throws {TypeError} If `text` is not a string, a type is unknown, or a custom pattern is malformed.
 */
export const detect = (text: string, options?: PiiDetectOptions): PiiMatch[] => {
  assertText(text, 'detect')
  return detectText(
    text,
    resolveTypes(options?.types),
    resolveCustomPatterns(options?.customPatterns),
    '',
  )
}

/**
 * Replaces the PII in a string.
 *
 * @param text - The text to redact.
 * @param options - Types, mode (default `'placeholder'`) and mode settings.
 * @returns The redacted text and the replaced spans (indices into the input).
 * @throws {TypeError} If `text` is not a string, or a type, mode or custom pattern is invalid.
 * @throws {RangeError} If `preserveLast` is not a whole number ≥ 0, or the hash salt is too short.
 * @throws {Error} A 503 `config.notConfigured` error in `hash` mode with no salt configured.
 */
export const redact = (text: string, options?: PiiOptions): PiiRedactResult => {
  assertText(text, 'redact')
  return redactText(text, resolveOptions(options), '')
}

/**
 * Returns a redacted deep copy of a value. Strings are redacted, sensitive
 * properties replaced whole, and the input is never mutated.
 *
 * @param value - Any value: object, array, Map, Set, Error, string, number, ….
 * @param options - Redaction options plus extra sensitive property names.
 * @returns The redacted copy.
 * @throws {TypeError} For invalid options (see {@link redact}) or malformed `sensitiveKeys`.
 * @throws {RangeError} For an invalid `preserveLast` or a short hash salt.
 * @throws {Error} A 503 `config.notConfigured` error in `hash` mode with no salt configured.
 */
export const redactObject = <T>(value: T, options?: PiiRedactObjectOptions): T => {
  const resolved = resolveOptions(options)
  const sensitive = resolveSensitiveKeys(options?.sensitiveKeys)
  return redactValue(value, resolved, sensitive) as T
}

/**
 * The default PII provider, for `setProvider()` from `@molecule/api-pii`.
 */
export const provider: PiiProvider = { detect, redact, redactObject }
