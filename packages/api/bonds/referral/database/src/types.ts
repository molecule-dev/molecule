/**
 * Configuration for the database-backed referral provider.
 *
 * @module
 */

/**
 * Options for `createProvider()`. Every field is optional.
 */
export interface DatabaseReferralConfig {
  /**
   * Table holding the referral codes (letters, digits and `_`; it is written into SQL).
   *
   * @defaultValue 'referral_codes'
   */
  codesTableName?: string

  /**
   * Table holding one row per referred signup (letters, digits and `_`).
   *
   * @defaultValue 'referral_attributions'
   */
  attributionsTableName?: string

  /**
   * Length of generated codes, 6 to 32. Eight characters from the 32-letter
   * alphabet give 32^8 (about 1.1 trillion) codes, so valid codes cannot be
   * found by guessing.
   *
   * @defaultValue 8
   */
  codeLength?: number

  /**
   * How many generated codes to try before giving up when a code is taken, 1 to 20.
   *
   * @defaultValue 5
   */
  maxAttempts?: number

  /**
   * ISO 4217 currency stored with a reward whose `currency` is omitted.
   *
   * @defaultValue 'USD'
   */
  defaultCurrency?: string
}
