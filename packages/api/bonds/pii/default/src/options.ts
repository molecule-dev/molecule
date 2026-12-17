/**
 * Option validation. Every option is checked at the start of each call, so a
 * typo (`'credit-card'`), a missing hash salt or a bad `preserveLast` fails
 * loudly on the first call — not silently, and not only once PII happens to
 * show up in production text.
 *
 * @module
 */

import {
  PII_ENTITY_TYPES,
  PII_REDACT_MODES,
  type PiiCustomPattern,
  type PiiEntityType,
  type PiiOptions,
  type PiiRedactMode,
} from '@molecule/api-pii'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { MIN_HASH_SALT_LENGTH, PII_HASH_SALT_KEY } from './secrets.js'
import { DEFAULT_SENSITIVE_KEYS, normalizeKeyName } from './sensitive-keys.js'

/**
 * Fully validated redaction settings.
 */
export interface ResolvedOptions {
  /** Built-in entity types to run. */
  types: ReadonlySet<PiiEntityType>
  /** Caller patterns, always run. */
  customPatterns: readonly PiiCustomPattern[]
  /** Replacement mode. */
  mode: PiiRedactMode
  /** `mask` mode: trailing letters/digits to keep. */
  preserveLast: number
  /** `hash` mode: the HMAC key (empty in other modes). */
  hashSalt: string
}

const ALL_TYPES: ReadonlySet<PiiEntityType> = new Set(PII_ENTITY_TYPES)

/**
 * Narrows an unknown value to a known entity type.
 *
 * @param value - The value to check.
 * @returns `true` for a known entity type.
 */
const isEntityType = (value: unknown): value is PiiEntityType =>
  typeof value === 'string' && ALL_TYPES.has(value as PiiEntityType)

/**
 * Narrows an unknown value to a known redaction mode.
 *
 * @param value - The value to check.
 * @returns `true` for a known mode.
 */
const isRedactMode = (value: unknown): value is PiiRedactMode =>
  typeof value === 'string' && (PII_REDACT_MODES as readonly string[]).includes(value)

/**
 * Throws unless `text` is a string.
 *
 * @param text - The value passed as text.
 * @param method - The public method name, for the error message.
 * @throws {TypeError} If `text` is not a string.
 */
export const assertText = (text: unknown, method: string): void => {
  if (typeof text !== 'string') {
    throw new TypeError(
      `${method}() expects a string, got ${text === null ? 'null' : typeof text}.`,
    )
  }
}

/**
 * Validates `options.types`.
 *
 * @param types - The caller's value.
 * @returns The set of built-in types to run (all of them when omitted).
 * @throws {TypeError} If it is not an array of known entity types.
 */
export const resolveTypes = (types: unknown): ReadonlySet<PiiEntityType> => {
  if (types === undefined) return ALL_TYPES
  if (!Array.isArray(types))
    throw new TypeError('PII option `types` must be an array of entity types.')
  const selected = new Set<PiiEntityType>()
  for (const type of types) {
    if (!isEntityType(type)) {
      throw new TypeError(
        `Unknown PII entity type ${JSON.stringify(type)}. Use one of: ${PII_ENTITY_TYPES.join(', ')}.`,
      )
    }
    selected.add(type)
  }
  return selected
}

/**
 * Validates `options.customPatterns`.
 *
 * @param patterns - The caller's value.
 * @returns The patterns (empty when omitted).
 * @throws {TypeError} If an entry lacks a non-empty `label` or a RegExp `pattern`.
 */
export const resolveCustomPatterns = (patterns: unknown): readonly PiiCustomPattern[] => {
  if (patterns === undefined) return []
  if (!Array.isArray(patterns)) {
    throw new TypeError('PII option `customPatterns` must be an array of { label, pattern }.')
  }
  return patterns.map((entry: unknown, index): PiiCustomPattern => {
    const label: unknown =
      entry !== null && typeof entry === 'object' ? Reflect.get(entry, 'label') : undefined
    const pattern: unknown =
      entry !== null && typeof entry === 'object' ? Reflect.get(entry, 'pattern') : undefined
    if (typeof label !== 'string' || label.trim() === '' || !(pattern instanceof RegExp)) {
      throw new TypeError(
        `PII option customPatterns[${index}] must be { label: non-empty string, pattern: RegExp }.`,
      )
    }
    return { label, pattern }
  })
}

/**
 * Resolves the HMAC key for `hash` mode: `options.hashSalt`, else the
 * `PII_HASH_SALT` environment variable.
 *
 * @param hashSalt - The caller's `hashSalt` option.
 * @returns The salt.
 * @throws {Error} A 503 `config.notConfigured` error when no salt is set.
 * @throws {RangeError} When the salt is shorter than 16 characters.
 */
export const resolveHashSalt = (hashSalt: unknown): string => {
  if (hashSalt !== undefined) {
    if (typeof hashSalt !== 'string' || hashSalt.length < MIN_HASH_SALT_LENGTH) {
      throw new RangeError(
        `PII option hashSalt must be a string of at least ${MIN_HASH_SALT_LENGTH} characters: a short salt lets anyone reverse the hashes by hashing guesses. Generate one with \`openssl rand -hex 32\`.`,
      )
    }
    return hashSalt
  }
  const fromEnv = process.env[PII_HASH_SALT_KEY]
  if (fromEnv === undefined || fromEnv === '') {
    throw configNotConfiguredError(PII_HASH_SALT_KEY, "PII redaction in 'hash' mode")
  }
  if (fromEnv.length < MIN_HASH_SALT_LENGTH) {
    throw new RangeError(
      `${PII_HASH_SALT_KEY} must be at least ${MIN_HASH_SALT_LENGTH} characters: a short salt lets anyone reverse the hashes by hashing guesses. Generate one with \`openssl rand -hex 32\`.`,
    )
  }
  return fromEnv
}

/**
 * Validates every redaction option and applies defaults.
 *
 * @param options - The caller's options (may be omitted).
 * @returns The resolved options.
 * @throws {TypeError} For an unknown type or mode, or malformed custom patterns.
 * @throws {RangeError} For a negative or fractional `preserveLast`, or a short salt.
 * @throws {Error} A 503 `config.notConfigured` error in `hash` mode without a salt.
 */
export const resolveOptions = (options: PiiOptions | undefined): ResolvedOptions => {
  const mode: unknown = options?.mode ?? 'placeholder'
  if (!isRedactMode(mode)) {
    throw new TypeError(
      `Unknown PII redaction mode ${JSON.stringify(mode)}. Use one of: ${PII_REDACT_MODES.join(', ')}.`,
    )
  }
  const preserveLast: unknown = options?.preserveLast ?? 0
  if (typeof preserveLast !== 'number' || !Number.isInteger(preserveLast) || preserveLast < 0) {
    throw new RangeError('PII option preserveLast must be a whole number of 0 or more.')
  }
  return {
    types: resolveTypes(options?.types),
    customPatterns: resolveCustomPatterns(options?.customPatterns),
    mode,
    preserveLast,
    hashSalt: mode === 'hash' ? resolveHashSalt(options?.hashSalt) : '',
  }
}

/**
 * Validates `sensitiveKeys` and merges it with the defaults.
 *
 * @param keys - The caller's extra sensitive property names.
 * @returns Normalized names (lowercase letters and digits only), defaults first.
 * @throws {TypeError} If it is not an array of non-empty strings.
 */
export const resolveSensitiveKeys = (keys: unknown): readonly string[] => {
  const normalizedDefaults = DEFAULT_SENSITIVE_KEYS.map(normalizeKeyName)
  if (keys === undefined) return normalizedDefaults
  if (!Array.isArray(keys))
    throw new TypeError('PII option `sensitiveKeys` must be an array of strings.')
  const extra = keys.map((key: unknown, index) => {
    const normalized = typeof key === 'string' ? normalizeKeyName(key) : ''
    if (normalized === '') {
      throw new TypeError(
        `PII option sensitiveKeys[${index}] must be a property name containing letters or digits.`,
      )
    }
    return normalized
  })
  return [...new Set([...normalizedDefaults, ...extra])]
}
