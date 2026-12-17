/**
 * Type definitions for the PII detection and redaction core interface.
 *
 * @module
 */

/**
 * Every entity type a PII provider can report, in a stable order. Useful for
 * validating configuration and for building a `types` allow-list.
 */
export const PII_ENTITY_TYPES = [
  'email',
  'phone',
  'ssn',
  'credit_card',
  'iban',
  'ip_address',
  'api_key',
  'jwt',
  'custom',
] as const

/**
 * The kind of personal or secret data a match holds. `custom` marks a match
 * from one of the caller's `customPatterns`; its `label` names the pattern.
 */
export type PiiEntityType = (typeof PII_ENTITY_TYPES)[number]

/**
 * Every redaction mode, in a stable order.
 */
export const PII_REDACT_MODES = ['mask', 'placeholder', 'hash', 'remove'] as const

/**
 * How `redact()` replaces each match:
 *
 * - `placeholder` (the default) — a type tag such as `[EMAIL]` or
 *   `[CREDIT_CARD]` (a custom pattern's tag is its label in upper snake case).
 * - `mask` — every letter and digit becomes `*`; punctuation and spacing stay,
 *   so the shape survives (`****-****-****-1111` with `preserveLast: 4`).
 * - `hash` — the type tag plus a keyed HMAC-SHA256 digest
 *   (`[EMAIL:9f86d081884c7d65]`): equal values give equal tokens, so records
 *   stay joinable without the raw value. Needs a salt.
 * - `remove` — the match is deleted.
 */
export type PiiRedactMode = (typeof PII_REDACT_MODES)[number]

/**
 * One detected span of PII in the scanned text.
 */
export interface PiiMatch {
  /** What kind of PII this is. */
  type: PiiEntityType
  /** Index of the first character of the match in the scanned text. */
  start: number
  /** Index just past the last character of the match (exclusive), so `text.slice(start, end) === value`. */
  end: number
  /** The matched text exactly as it appears in the input. */
  value: string
  /** How sure the detector is, from `0` (a guess) to `1` (certain). */
  confidence: number
  /** Extra detail: the custom pattern's label, a card brand, or an API key's issuer. */
  label?: string
}

/**
 * A caller-defined pattern reported as type `custom` with this label.
 */
export interface PiiCustomPattern {
  /** Names the pattern in matches and in placeholders (`employee_id` → `[EMPLOYEE_ID]`). */
  label: string
  /** The pattern to find. Flags are kept (`g` is added for scanning); the caller's RegExp object is never mutated. */
  pattern: RegExp
}

/**
 * Options for detection and redaction.
 */
export interface PiiOptions {
  /**
   * The built-in entity types to look for. Defaults to all of them. An unknown
   * type throws, so a typo can never silently switch a detector off.
   * `customPatterns` always run when given, whatever this list holds.
   */
  types?: PiiEntityType[]
  /** How matches are replaced. Defaults to `'placeholder'`. */
  mode?: PiiRedactMode
  /**
   * `mask` mode only: how many trailing letters/digits stay visible (e.g. `4`
   * for a card's last four). Never reveals more than half of a match's
   * letters and digits. Defaults to `0`.
   */
  preserveLast?: number
  /**
   * `hash` mode only: the HMAC key (16+ characters). Falls back to the
   * provider's configured salt; `hash` mode throws when neither is set.
   */
  hashSalt?: string
  /** Extra patterns to detect, reported as type `custom`. */
  customPatterns?: PiiCustomPattern[]
}

/**
 * Options accepted by `detect()`: only what changes WHICH spans are found.
 */
export type PiiDetectOptions = Pick<PiiOptions, 'types' | 'customPatterns'>

/**
 * Options accepted by `redactObject()`.
 */
export type PiiRedactObjectOptions = PiiOptions & {
  /**
   * Extra property names whose whole value is redacted, ADDED to the
   * provider's defaults (`password`, `secret`, `token`, `authorization`,
   * `cookie`, `ssn`, …), which always apply.
   */
  sensitiveKeys?: string[]
}

/**
 * A match as reported by `redact()`: its raw value is left out so the result
 * can be logged safely, and `replacement` is what took its place.
 */
export type PiiRedactedMatch = Omit<PiiMatch, 'value'> & {
  /** The text that replaced the match (`''` in `remove` mode). */
  replacement: string
}

/**
 * The result of redacting one string.
 */
export interface PiiRedactResult {
  /** The input with every match replaced. */
  text: string
  /** One entry per replaced span, in order; `start`/`end` index the ORIGINAL input. */
  matches: PiiRedactedMatch[]
  /** How many spans were replaced (`matches.length`). */
  redactedCount: number
}

/**
 * A PII detection and redaction provider. Bond packages (e.g.
 * `@molecule/api-pii-default`) implement this interface.
 *
 * Every method is synchronous and never mutates its input.
 */
export interface PiiProvider {
  /**
   * Finds PII in a string.
   *
   * @param text - The text to scan.
   * @param options - Which entity types to detect, plus custom patterns.
   * @returns Non-overlapping matches sorted by `start`.
   */
  detect(text: string, options?: PiiDetectOptions): PiiMatch[]

  /**
   * Replaces the PII in a string.
   *
   * @param text - The text to redact.
   * @param options - Entity types, redaction mode and mode settings.
   * @returns The redacted text and what was replaced.
   */
  redact(text: string, options?: PiiOptions): PiiRedactResult

  /**
   * Returns a redacted deep copy of a value: every string in it is redacted
   * and every sensitive property's value is replaced whole. The input is
   * never mutated.
   *
   * @param value - The value to copy (object, array, string, …).
   * @param options - Redaction options plus extra sensitive property names.
   * @returns The redacted copy.
   */
  redactObject<T>(value: T, options?: PiiRedactObjectOptions): T
}
