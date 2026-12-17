/**
 * PII bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-pii-default`) export a `provider`; the
 * application bonds it with `setProvider()` at startup and calls
 * `detectPii()`, `redactPii()` or `redactPiiObject()` wherever text or records
 * leave its control.
 *
 * @module
 */

import {
  bond,
  expectBond,
  get as bondGet,
  isBonded,
  require as bondRequire,
} from '@molecule/api-bond'

import type {
  PiiDetectOptions,
  PiiMatch,
  PiiOptions,
  PiiProvider,
  PiiRedactObjectOptions,
  PiiRedactResult,
} from './types.js'

/** The bond category PII providers are registered under. */
export const BOND_TYPE = 'pii'
expectBond(BOND_TYPE)

/**
 * Registers a PII provider as the active singleton. Called once during
 * application startup with a bond package's `provider`.
 *
 * @param provider - The PII provider implementation to bond.
 */
export const setProvider = (provider: PiiProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded PII provider, or `undefined` when none is bonded.
 * Use `requireProvider()` (or the `*Pii()` helpers, which throw) on paths
 * that must redact: skipping redaction because nothing is bonded would leak.
 *
 * @returns The bonded PII provider, or `undefined`.
 */
export const getProvider = (): PiiProvider | undefined => {
  return bondGet<PiiProvider>(BOND_TYPE)
}

/**
 * Checks whether a PII provider is currently bonded.
 *
 * @returns `true` if a PII provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded PII provider, throwing if none is bonded.
 *
 * @returns The bonded PII provider.
 * @throws {Error} If no PII provider has been bonded.
 */
export const requireProvider = (): PiiProvider => {
  return bondRequire<PiiProvider>(BOND_TYPE)
}

/**
 * Finds PII in a string with the bonded provider.
 *
 * @param text - The text to scan.
 * @param options - Which entity types to detect, plus custom patterns.
 * @returns Non-overlapping matches sorted by `start`.
 * @throws {Error} If no PII provider has been bonded.
 */
export const detectPii = (text: string, options?: PiiDetectOptions): PiiMatch[] => {
  return requireProvider().detect(text, options)
}

/**
 * Replaces the PII in a string with the bonded provider.
 *
 * @param text - The text to redact.
 * @param options - Entity types, redaction mode and mode settings.
 * @returns The redacted text and what was replaced.
 * @throws {Error} If no PII provider has been bonded.
 */
export const redactPii = (text: string, options?: PiiOptions): PiiRedactResult => {
  return requireProvider().redact(text, options)
}

/**
 * Returns a redacted deep copy of a value with the bonded provider. The input
 * is never mutated.
 *
 * @param value - The value to copy (object, array, string, …).
 * @param options - Redaction options plus extra sensitive property names.
 * @returns The redacted copy.
 * @throws {Error} If no PII provider has been bonded.
 */
export const redactPiiObject = <T>(value: T, options?: PiiRedactObjectOptions): T => {
  return requireProvider().redactObject(value, options)
}
