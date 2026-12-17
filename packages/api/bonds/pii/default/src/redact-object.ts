/**
 * Deep redaction of structured values (`redactObject()`): builds a redacted
 * copy and never mutates the input.
 *
 * @module
 */

import type { ResolvedOptions } from './options.js'
import { redactText } from './redact.js'
import { isSensitiveKey } from './sensitive-keys.js'

/** Containers nested deeper than this are replaced by {@link TRUNCATED}. */
export const MAX_DEPTH = 512

/** Stands in for a reference back to an object that contains it. */
export const CIRCULAR = '[Circular]'

/** Stands in for a container nested deeper than {@link MAX_DEPTH}. */
export const TRUNCATED = '[Truncated]'

/** A sensitive property's value in `placeholder` and `hash` modes. */
export const SENSITIVE_PLACEHOLDER = '[REDACTED]'

/** A sensitive property's value in `mask` mode: fixed, so the length never leaks. */
export const SENSITIVE_MASK = '********'

/** Marks a property to drop (`remove` mode on a sensitive key). */
const OMIT = Symbol('omit')

/**
 * Per-call walk state.
 */
interface WalkState {
  /** Resolved redaction options. */
  options: ResolvedOptions
  /** Normalized sensitive property names. */
  sensitive: readonly string[]
  /** The containers on the current path, for cycle detection. */
  ancestors: WeakSet<object>
}

/**
 * Turns a property name into context words for keyword-gated detectors
 * (`mobilePhone` → `mobile Phone`, `ssn_last` → `ssn last`).
 *
 * @param key - The property name.
 * @returns Space-separated words.
 */
const keyContext = (key: string): string =>
  key
    .slice(-64)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[^A-Za-z0-9]+/g, ' ')

/**
 * Objects returned as-is: binary data and built-ins whose state lives in
 * internal slots that a property copy cannot carry.
 *
 * @param value - An object.
 * @returns `true` when the object is returned unchanged.
 */
const isOpaque = (value: object): boolean =>
  value instanceof Date ||
  value instanceof RegExp ||
  value instanceof ArrayBuffer ||
  ArrayBuffer.isView(value) ||
  value instanceof Promise ||
  value instanceof WeakMap ||
  value instanceof WeakSet ||
  value instanceof WeakRef

/**
 * Defines an own enumerable data property (safe for `__proto__` and other
 * special names that plain assignment would misinterpret).
 *
 * @param target - The object to write.
 * @param key - The property name.
 * @param value - The value.
 */
const defineValue = (target: object, key: string, value: unknown): void => {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

/**
 * Defines an own non-enumerable data property, as `Error` defines `message`.
 *
 * @param target - The object to write.
 * @param key - The property name.
 * @param value - The value.
 */
const defineHidden = (target: object, key: string, value: unknown): void => {
  Object.defineProperty(target, key, {
    value,
    enumerable: false,
    writable: true,
    configurable: true,
  })
}

/**
 * Picks a free name when redaction makes two keys equal (two email keys both
 * become `[EMAIL]`): the first keeps the name, later ones get `_2`, `_3`, ….
 *
 * @param key - The redacted key.
 * @param taken - Whether a name is already used in the copy.
 * @param counters - Next suffix per base name, so N collisions cost O(N).
 * @returns A name not yet taken.
 */
const freeName = (
  key: string,
  taken: (name: string) => boolean,
  counters: Map<string, number>,
): string => {
  if (!taken(key)) return key
  let suffix = counters.get(key) ?? 2
  while (taken(`${key}_${suffix}`)) suffix++
  counters.set(key, suffix + 1)
  return `${key}_${suffix}`
}

/**
 * The replacement for a sensitive property's value. `null`, `undefined` and
 * booleans hold no secret and stay; any other value is replaced whole
 * (never hashed: equal hashes would reveal that two secrets match).
 *
 * @param value - The property's value.
 * @param state - Walk state.
 * @returns The replacement, or {@link OMIT} to drop the property.
 */
const redactSensitive = (value: unknown, state: WalkState): unknown => {
  if (value === null || value === undefined || typeof value === 'boolean') return value
  if (state.options.mode === 'remove') return OMIT
  return state.options.mode === 'mask' ? SENSITIVE_MASK : SENSITIVE_PLACEHOLDER
}

/**
 * Redacts a string with the walk's options.
 *
 * @param text - The string.
 * @param context - Context words from the enclosing property name.
 * @param state - Walk state.
 * @returns The redacted string.
 */
const redactString = (text: string, context: string, state: WalkState): string =>
  redactText(text, state.options, context).text

/**
 * Scans a non-negative integer's digits (a card or phone number stored as a
 * number). Any detected PII turns it into its redacted string.
 *
 * @param value - The number.
 * @param context - Context words from the enclosing property name.
 * @param state - Walk state.
 * @returns The number unchanged, or the redacted digit string.
 */
const redactInteger = (value: number | bigint, context: string, state: WalkState): unknown => {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return value
  const digits = String(value)
  if (digits.length < 9 || digits.startsWith('-')) return value
  const result = redactText(digits, state.options, context)
  return result.redactedCount > 0 ? result.text : value
}

/**
 * Copies a property set (own enumerable string keys) into `target`,
 * redacting keys and values and replacing sensitive values whole.
 *
 * @param source - The object to read.
 * @param target - The copy to fill.
 * @param depth - The source's nesting depth.
 * @param state - Walk state.
 */
const copyProperties = (source: object, target: object, depth: number, state: WalkState): void => {
  const counters = new Map<string, number>()
  const taken = (name: string): boolean => Object.hasOwn(target, name)
  for (const key of Object.keys(source)) {
    const child: unknown = Reflect.get(source, key)
    const value = isSensitiveKey(key, state.sensitive)
      ? redactSensitive(child, state)
      : walk(child, keyContext(key), depth + 1, state)
    if (value === OMIT) continue
    defineValue(target, freeName(redactString(key, '', state), taken, counters), value)
  }
}

/**
 * Copies a Map, redacting string keys and every value.
 *
 * @param source - The Map.
 * @param context - Context words from the enclosing property name.
 * @param depth - The Map's nesting depth.
 * @param state - Walk state.
 * @returns The redacted Map.
 */
const copyMap = (
  source: Map<unknown, unknown>,
  context: string,
  depth: number,
  state: WalkState,
): Map<unknown, unknown> => {
  const copy = new Map<unknown, unknown>()
  const counters = new Map<string, number>()
  const taken = (name: string): boolean => copy.has(name)
  for (const [key, child] of source) {
    if (typeof key !== 'string') {
      copy.set(walk(key, context, depth + 1, state), walk(child, context, depth + 1, state))
      continue
    }
    const value = isSensitiveKey(key, state.sensitive)
      ? redactSensitive(child, state)
      : walk(child, keyContext(key), depth + 1, state)
    if (value === OMIT) continue
    copy.set(freeName(redactString(key, '', state), taken, counters), value)
  }
  return copy
}

/**
 * Copies an Error, keeping its prototype (so `instanceof` still holds) and
 * redacting `message`, `stack`, `cause`, `errors` and its own properties.
 *
 * @param source - The error.
 * @param context - Context words from the enclosing property name.
 * @param depth - The error's nesting depth.
 * @param state - Walk state.
 * @returns The redacted error.
 */
const copyError = (source: Error, context: string, depth: number, state: WalkState): Error => {
  const copy: Error = Object.create(Object.getPrototypeOf(source))
  defineHidden(copy, 'message', redactString(String(source.message), context, state))
  if (Object.hasOwn(source, 'name'))
    defineHidden(copy, 'name', walk(source.name, context, depth + 1, state))
  if (typeof source.stack === 'string')
    defineHidden(copy, 'stack', redactString(source.stack, context, state))
  if (Object.hasOwn(source, 'cause'))
    defineHidden(copy, 'cause', walk(source.cause, context, depth + 1, state))
  if (source instanceof AggregateError) {
    defineHidden(copy, 'errors', walk(source.errors, context, depth + 1, state))
  }
  copyProperties(source, copy, depth, state)
  return copy
}

/**
 * Redacts one value of any type.
 *
 * @param value - The value.
 * @param context - Context words from the enclosing property name.
 * @param depth - Nesting depth of `value`.
 * @param state - Walk state.
 * @returns The redacted copy (or the value itself when nothing can hold PII).
 */
const walk = (value: unknown, context: string, depth: number, state: WalkState): unknown => {
  if (typeof value === 'string') return redactString(value, context, state)
  if (typeof value === 'number' || typeof value === 'bigint')
    return redactInteger(value, context, state)
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_DEPTH) return TRUNCATED
  if (state.ancestors.has(value)) return CIRCULAR
  if (isOpaque(value)) return value
  if (value instanceof URL || value instanceof URLSearchParams) {
    return redactString(value.toString(), context, state)
  }
  state.ancestors.add(value)
  try {
    if (Array.isArray(value))
      return value.map((item: unknown) => walk(item, context, depth + 1, state))
    if (value instanceof Map) return copyMap(value, context, depth, state)
    if (value instanceof Set) {
      return new Set(Array.from(value, (item: unknown) => walk(item, context, depth + 1, state)))
    }
    if (value instanceof Error) return copyError(value, context, depth, state)
    const copy: object = Object.getPrototypeOf(value) === null ? Object.create(null) : {}
    copyProperties(value, copy, depth, state)
    return copy
  } finally {
    state.ancestors.delete(value)
  }
}

/**
 * Builds a redacted deep copy of `value`.
 *
 * @param value - Any value.
 * @param options - Resolved redaction options.
 * @param sensitive - Normalized sensitive property names.
 * @returns The redacted copy.
 */
export const redactValue = (
  value: unknown,
  options: ResolvedOptions,
  sensitive: readonly string[],
): unknown => walk(value, '', 0, { options, sensitive, ancestors: new WeakSet() })
