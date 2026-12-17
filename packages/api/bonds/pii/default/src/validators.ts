/**
 * Checksum and structure validators that keep the detectors precise: a digit
 * run only counts as a card when it passes Luhn, an IBAN only when its
 * country length and ISO 13616 mod-97 checksum agree, and so on.
 *
 * @module
 */

/**
 * Checks a digit string with the Luhn (mod-10) algorithm used by payment card
 * numbers.
 *
 * @param digits - Digits only (no spaces or hyphens).
 * @returns `true` when `digits` is non-empty, all digits, and passes Luhn.
 */
export const isValidLuhn = (digits: string): boolean => {
  if (!/^\d+$/.test(digits)) return false
  let sum = 0
  let double = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = digits.charCodeAt(i) - 48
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
 * The card brand a number's issuer prefix and length belong to, or
 * `undefined` for a number no major network issues.
 *
 * @param digits - The card number, digits only.
 * @returns A lowercase brand name such as `'visa'` or `'amex'`, or `undefined`.
 */
export const cardBrand = (digits: string): string | undefined => {
  const length = digits.length
  if (digits.startsWith('4') && (length === 13 || length === 16 || length === 19)) return 'visa'
  if (length === 16 && /^(?:5[1-5]|2(?:22[1-9]|2[3-9]\d|[3-6]\d\d|7[01]\d|720))/.test(digits)) {
    return 'mastercard'
  }
  if (length === 15 && /^3[47]/.test(digits)) return 'amex'
  if (length >= 16 && /^(?:6011|64[4-9]|65)/.test(digits)) return 'discover'
  if (length >= 16 && /^35(?:2[89]|[3-8]\d)/.test(digits)) return 'jcb'
  if (length >= 14 && /^3(?:0[0-5]|[689])/.test(digits)) return 'diners'
  if (length >= 16 && digits.startsWith('62')) return 'unionpay'
  if (/^(?:5[06-9]|6\d)/.test(digits)) return 'maestro'
  return undefined
}

/**
 * Whether a digit string is plausibly a payment card number: 13–19 digits,
 * a payment-industry first digit (2–6), not one repeated digit, and a valid
 * Luhn checksum.
 *
 * @param digits - Digits only.
 * @returns `true` for a plausible card number.
 */
export const isPlausibleCardNumber = (digits: string): boolean =>
  digits.length >= 13 &&
  digits.length <= 19 &&
  /^[2-6]/.test(digits) &&
  !/^(\d)\1*$/.test(digits) &&
  isValidLuhn(digits)

/**
 * IBAN length per country, from the SWIFT IBAN registry (ISO 13616).
 */
export const IBAN_LENGTHS: Readonly<Record<string, number>> = {
  AD: 24,
  AE: 23,
  AL: 28,
  AT: 20,
  AZ: 28,
  BA: 20,
  BE: 16,
  BG: 22,
  BH: 22,
  BI: 27,
  BR: 29,
  BY: 28,
  CH: 21,
  CR: 22,
  CY: 28,
  CZ: 24,
  DE: 22,
  DJ: 27,
  DK: 18,
  DO: 28,
  EE: 20,
  EG: 29,
  ES: 24,
  FI: 18,
  FK: 18,
  FO: 18,
  FR: 27,
  GB: 22,
  GE: 22,
  GI: 23,
  GL: 18,
  GR: 27,
  GT: 28,
  HN: 28,
  HR: 21,
  HU: 28,
  IE: 22,
  IL: 23,
  IQ: 23,
  IS: 26,
  IT: 27,
  JO: 30,
  KW: 30,
  KZ: 20,
  LB: 28,
  LC: 32,
  LI: 21,
  LT: 20,
  LU: 20,
  LV: 21,
  LY: 25,
  MC: 27,
  MD: 24,
  ME: 22,
  MK: 19,
  MN: 20,
  MR: 27,
  MT: 31,
  MU: 30,
  NI: 28,
  NL: 18,
  NO: 15,
  OM: 23,
  PK: 24,
  PL: 28,
  PS: 29,
  PT: 25,
  QA: 29,
  RO: 24,
  RS: 22,
  RU: 33,
  SA: 24,
  SC: 31,
  SD: 18,
  SE: 24,
  SI: 19,
  SK: 24,
  SM: 27,
  SO: 23,
  ST: 25,
  SV: 28,
  TL: 23,
  TN: 24,
  TR: 26,
  UA: 29,
  VA: 22,
  VG: 24,
  XK: 20,
  YE: 30,
}

/**
 * Validates an IBAN: a registry country code, that country's exact length,
 * check digits 02–98, and the ISO 13616 mod-97 checksum.
 *
 * @param iban - The IBAN, with or without spaces, in any letter case.
 * @returns `true` for a valid IBAN.
 */
export const isValidIban = (iban: string): boolean => {
  const compact = iban.replace(/ /g, '').toUpperCase()
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(compact)) return false
  if (IBAN_LENGTHS[compact.slice(0, 2)] !== compact.length) return false
  const checkDigits = compact.slice(2, 4)
  if (checkDigits === '00' || checkDigits === '01' || checkDigits === '99') return false
  const rearranged = compact.slice(4) + compact.slice(0, 4)
  let remainder = 0
  for (let i = 0; i < rearranged.length; i++) {
    const code = rearranged.charCodeAt(i)
    // Digits contribute one decimal digit; letters A–Z contribute two (10–35).
    remainder =
      code <= 57 ? (remainder * 10 + (code - 48)) % 97 : (remainder * 100 + (code - 55)) % 97
  }
  return remainder === 1
}

/**
 * Validates a dotted-decimal IPv4 address (four 0–255 octets, no leading zeros).
 *
 * @param address - The candidate address.
 * @returns `true` for a valid IPv4 address.
 */
export const isValidIpv4 = (address: string): boolean => {
  const octets = address.split('.')
  return (
    octets.length === 4 &&
    octets.every((octet) => /^(?:0|[1-9]\d{0,2})$/.test(octet) && Number(octet) <= 255)
  )
}

/**
 * Validates an IPv6 address in full, `::`-compressed or IPv4-suffixed form.
 * Compressed addresses with fewer than three written groups (`::1`,
 * `fe80::1`, and text like `a::b`) are rejected: loopback and bare
 * link-local addresses identify no one, and the shape is common in code.
 *
 * @param address - The candidate address.
 * @returns `true` for a valid, identifying IPv6 address.
 */
export const isValidIpv6 = (address: string): boolean => {
  let body = address
  let embeddedGroups = 0
  const lastColon = body.lastIndexOf(':')
  const tail = body.slice(lastColon + 1)
  if (tail.includes('.')) {
    if (!isValidIpv4(tail)) return false
    body = body.slice(0, lastColon + 1) + '0'
    embeddedGroups = 1
  }
  const compressed = body.indexOf('::')
  if (compressed !== body.lastIndexOf('::') || body.includes(':::')) return false
  const isGroup = (group: string): boolean => /^[0-9A-Fa-f]{1,4}$/.test(group)
  if (compressed === -1) {
    const groups = body.split(':')
    return groups.length + embeddedGroups === 8 && groups.every(isGroup)
  }
  const head = body.slice(0, compressed)
  const rest = body.slice(compressed + 2)
  const groups = [...(head ? head.split(':') : []), ...(rest ? rest.split(':') : [])]
  return (
    groups.every(isGroup) &&
    groups.length + embeddedGroups <= 7 &&
    groups.length + embeddedGroups >= 3
  )
}

/**
 * Whether three SSN parts form an issuable US Social Security number: area
 * not `000`, `666` or `900`–`999`; group not `00`; serial not `0000`.
 *
 * @param area - The 3-digit area number.
 * @param group - The 2-digit group number.
 * @param serial - The 4-digit serial number.
 * @returns `true` when the parts are valid.
 */
export const isValidSsnParts = (area: string, group: string, serial: string): boolean =>
  /^\d{3}$/.test(area) &&
  /^\d{2}$/.test(group) &&
  /^\d{4}$/.test(serial) &&
  area !== '000' &&
  area !== '666' &&
  area[0] !== '9' &&
  group !== '00' &&
  serial !== '0000'
