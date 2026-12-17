/**
 * Tests for the checksum and structure validators.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import {
  cardBrand,
  IBAN_LENGTHS,
  isPlausibleCardNumber,
  isValidIban,
  isValidIpv4,
  isValidIpv6,
  isValidLuhn,
  isValidSsnParts,
} from '../validators.js'

/**
 * ISO 13616 mod-97 computed with BigInt, independent of the implementation.
 *
 * @param iban - A compact uppercase IBAN.
 * @returns The remainder.
 */
const bigMod97 = (iban: string): bigint => {
  const rearranged = iban.slice(4) + iban.slice(0, 4)
  const numeric = rearranged.replace(/[A-Z]/g, (letter) => String(letter.charCodeAt(0) - 55))
  return BigInt(numeric) % 97n
}

describe('isValidLuhn', () => {
  it.each([
    '4111111111111111',
    '4012888888881881',
    '4222222222222',
    '5555555555554444',
    '2221000000000009',
    '378282246310005',
    '6011111111111117',
    '3530111333300000',
    '30569309025904',
    '79927398713',
  ])('accepts %s', (digits) => {
    expect(isValidLuhn(digits)).toBe(true)
  })

  it.each(['4111111111111112', '79927398710', '1234567812345678'])('rejects %s', (digits) => {
    expect(isValidLuhn(digits)).toBe(false)
  })

  it('rejects empty and non-digit input', () => {
    expect(isValidLuhn('')).toBe(false)
    expect(isValidLuhn('4111 1111 1111 1111')).toBe(false)
    expect(isValidLuhn('41111111111111a1')).toBe(false)
  })
})

describe('isPlausibleCardNumber', () => {
  it('accepts Luhn-valid numbers of 13–19 digits starting 2–6', () => {
    expect(isPlausibleCardNumber('4111111111111111')).toBe(true)
    expect(isPlausibleCardNumber('4222222222222')).toBe(true)
    expect(isPlausibleCardNumber('378282246310005')).toBe(true)
  })

  it('rejects Luhn-valid numbers outside the payment-card shape', () => {
    // 12 digits, a non-payment first digit, and one digit repeated (which passes Luhn).
    expect(isValidLuhn('424242424242')).toBe(true)
    expect(isPlausibleCardNumber('424242424242')).toBe(false)
    const sevenSeries = Array.from({ length: 10 }, (_, d) => `799273987130000${d}`).find(
      isValidLuhn,
    )
    expect(sevenSeries).toBeDefined()
    expect(isPlausibleCardNumber(sevenSeries ?? '')).toBe(false)
    expect(isValidLuhn('4'.repeat(17))).toBe(true)
    expect(isPlausibleCardNumber('4'.repeat(17))).toBe(false)
    expect(isPlausibleCardNumber('0000000000000000')).toBe(false)
  })

  it('rejects Luhn failures and over-long numbers', () => {
    expect(isPlausibleCardNumber('4111111111111112')).toBe(false)
    expect(isPlausibleCardNumber('41111111111111111111')).toBe(false)
  })
})

describe('cardBrand', () => {
  it.each([
    ['4111111111111111', 'visa'],
    ['4222222222222', 'visa'],
    ['5555555555554444', 'mastercard'],
    ['2221000000000009', 'mastercard'],
    ['2720999999999996', 'mastercard'],
    ['378282246310005', 'amex'],
    ['6011111111111117', 'discover'],
    ['3530111333300000', 'jcb'],
    ['30569309025904', 'diners'],
    ['6200000000000005', 'unionpay'],
    ['5018000000000009', 'maestro'],
  ])('%s is %s', (digits, brand) => {
    expect(cardBrand(digits)).toBe(brand)
  })

  it('returns undefined for unknown issuer ranges', () => {
    expect(cardBrand('2000000000000000')).toBeUndefined()
    expect(cardBrand('2721000000000000')).toBeUndefined()
  })
})

describe('isValidIban', () => {
  it.each([
    'DE89370400440532013000',
    'GB82WEST12345698765432',
    'FR1420041010050500013M02606',
    'NL91ABNA0417164300',
    'BE68539007547034',
    'CH9300762011623852957',
    'NO9386011117947',
    'ES9121000418450200051332',
    'IT60X0542811101000000123456',
  ])('accepts %s', (iban) => {
    expect(isValidIban(iban)).toBe(true)
  })

  it('accepts spaces and lowercase', () => {
    expect(isValidIban('DE89 3704 0044 0532 0130 00')).toBe(true)
    expect(isValidIban('gb82 west 1234 5698 7654 32')).toBe(true)
  })

  it('rejects a wrong checksum', () => {
    expect(isValidIban('DE89370400440532013001')).toBe(false)
    expect(isValidIban('DE88370400440532013000')).toBe(false)
    expect(isValidIban('GB82WEST12345698765433')).toBe(false)
  })

  it('rejects the wrong length for the country', () => {
    expect(isValidIban('DE8937040044053201300')).toBe(false)
    expect(isValidIban('DE893704004405320130000')).toBe(false)
  })

  it('rejects unknown countries and malformed input', () => {
    expect(isValidIban('XX89370400440532013000')).toBe(false)
    expect(isValidIban('D189370400440532013000')).toBe(false)
    expect(isValidIban('DEAB370400440532013000')).toBe(false)
    expect(isValidIban('DE89-3704-0044-0532-0130-00')).toBe(false)
    expect(isValidIban('')).toBe(false)
  })

  it('agrees with an independent BigInt mod-97 on every check digit', () => {
    const bban = '370400440532013000'
    for (let n = 2; n <= 98; n++) {
      const iban = `DE${String(n).padStart(2, '0')}${bban}`
      expect(isValidIban(iban)).toBe(bigMod97(iban) === 1n)
    }
    expect(bigMod97('DE89370400440532013000')).toBe(1n)
  })

  it.each([
    ['99', '02'],
    ['00', '97'],
    ['01', '98'],
  ])(
    'rejects reserved check digits %s even when mod-97 passes (congruent to %s)',
    (reserved, twin) => {
      // Find a BBAN whose correct check digits are the twin, so the reserved
      // digits also satisfy mod-97 and only the explicit rule can reject them.
      const bban = Array.from(
        { length: 100 },
        (_, n) => `3704004405320130${String(n).padStart(2, '0')}`,
      ).find((candidate) => bigMod97(`DE${twin}${candidate}`) === 1n)
      expect(bban).toBeDefined()
      expect(isValidIban(`DE${twin}${bban}`)).toBe(true)
      expect(bigMod97(`DE${reserved}${bban}`)).toBe(1n)
      expect(isValidIban(`DE${reserved}${bban}`)).toBe(false)
    },
  )

  it('knows the registry lengths of major countries', () => {
    expect(IBAN_LENGTHS).toMatchObject({ DE: 22, GB: 22, FR: 27, NL: 18, NO: 15, RU: 33, LC: 32 })
  })
})

describe('isValidIpv4', () => {
  it.each(['192.168.1.1', '8.8.8.8', '0.0.0.0', '255.255.255.255', '203.0.113.7'])(
    'accepts %s',
    (ip) => {
      expect(isValidIpv4(ip)).toBe(true)
    },
  )

  it.each(['256.1.1.1', '1.2.3', '1.2.3.4.5', '01.2.3.4', '1..2.3', 'a.b.c.d', ''])(
    'rejects %s',
    (ip) => {
      expect(isValidIpv4(ip)).toBe(false)
    },
  )
})

describe('isValidIpv6', () => {
  it.each([
    '2001:0db8:85a3:0000:0000:8a2e:0370:7334',
    '2001:db8:85a3::8a2e:370:7334',
    '2001:db8::1',
    '::ffff:192.0.2.128',
    'fe80::1ff:fe23:4567:890a',
    '64:ff9b::192.0.2.33',
  ])('accepts %s', (ip) => {
    expect(isValidIpv6(ip)).toBe(true)
  })

  it.each([
    '::',
    '::1',
    'fe80::1',
    'a::b',
    '12:30:45',
    '1:2:3:4:5:6:7',
    '1:2:3:4:5:6:7:8:9',
    '2001:db8:::1',
    '2001::db8::1',
    '2001:db8::12345',
    '2001:db8::g',
    '::ffff:999.0.2.128',
    '1:2:3:4:5:6:7:1.2.3.4',
  ])('rejects %s', (ip) => {
    expect(isValidIpv6(ip)).toBe(false)
  })
})

describe('isValidSsnParts', () => {
  it('accepts issuable numbers', () => {
    expect(isValidSsnParts('123', '45', '6789')).toBe(true)
    expect(isValidSsnParts('899', '99', '9999')).toBe(true)
  })

  it.each([
    ['000', '12', '3456'],
    ['666', '12', '3456'],
    ['900', '12', '3456'],
    ['999', '12', '3456'],
    ['123', '00', '4567'],
    ['123', '45', '0000'],
    ['12', '345', '6789'],
  ])('rejects %s-%s-%s', (area, group, serial) => {
    expect(isValidSsnParts(area, group, serial)).toBe(false)
  })
})
