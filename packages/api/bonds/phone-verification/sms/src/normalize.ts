/**
 * Strict E.164 phone number normalization.
 *
 * @module
 */

import { PhoneVerificationError } from '@molecule/api-phone-verification'

const E164_RE = /^\+[1-9]\d{6,14}$/
const COUNTRY_CODE_RE = /^\+[1-9]\d{0,2}$/
const ALLOWED_INPUT_CHARS_RE = /^[\d+\s().-]+$/

/**
 * Options for {@link normalizeE164Phone}.
 */
export interface NormalizePhoneOptions {
  /**
   * Optional default country calling code (for example `'+1'`) prepended when the
   * user omits a leading `+` or `00` prefix. Leave unset to require explicit E.164 input.
   */
  defaultCountryCode?: string

  /**
   * When `defaultCountryCode` is set and the input begins with a national trunk
   * prefix `'0'`, strip that single leading `'0'` before prepending the country code.
   */
  stripLeadingZero?: boolean
}

/**
 * Normalizes a raw phone number string into strict ITU-T E.164 format (`+[1-9]dddddd...`,
 * 7 to 15 digits total). Throws {@link PhoneVerificationError} with code `'invalid_phone'`
 * on malformed or out-of-range inputs.
 *
 * @param raw - Raw user-supplied phone number.
 * @param options - Optional default country code handling.
 * @returns Normalized E.164 phone number.
 */
export function normalizeE164Phone(raw: string, options: NormalizePhoneOptions = {}): string {
  if (typeof raw !== 'string') {
    throw new PhoneVerificationError('invalid_phone', 'Phone number must be a valid E.164 string.')
  }

  const trimmed = raw.trim()
  if (!trimmed || !ALLOWED_INPUT_CHARS_RE.test(trimmed)) {
    throw new PhoneVerificationError(
      'invalid_phone',
      'Enter a valid phone number including country code (for example +14155552671).',
    )
  }

  const compact = trimmed.replace(/[\s().-]+/g, '')

  // Reject misplaced '+' characters (e.g. "123+456" or "++1415...")
  if (compact.indexOf('+', 1) !== -1) {
    throw new PhoneVerificationError(
      'invalid_phone',
      'Enter a valid phone number including country code (for example +14155552671).',
    )
  }

  let normalized = compact
  if (normalized.startsWith('00')) {
    normalized = `+${normalized.slice(2)}`
  } else if (!normalized.startsWith('+')) {
    const defaultCode = options.defaultCountryCode?.trim()
    if (!defaultCode || !COUNTRY_CODE_RE.test(defaultCode)) {
      throw new PhoneVerificationError(
        'invalid_phone',
        'Phone number must include a country code starting with "+" (for example +14155552671).',
      )
    }
    const national =
      options.stripLeadingZero && normalized.startsWith('0') ? normalized.slice(1) : normalized
    normalized = `${defaultCode}${national}`
  }

  if (!E164_RE.test(normalized)) {
    throw new PhoneVerificationError(
      'invalid_phone',
      'Enter a valid phone number in international E.164 format (7 to 15 digits).',
    )
  }

  return normalized
}
