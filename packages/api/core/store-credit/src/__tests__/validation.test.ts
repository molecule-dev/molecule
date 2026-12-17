/**
 * Tests for the shared amount, currency and code validators.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { GiftCardError } from '../errors.js'
import {
  isValidAmountCents,
  MAX_GIFT_CARD_AMOUNT_CENTS,
  MAX_GIFT_CARD_CODE_INPUT_LENGTH,
  normalizeCurrency,
  normalizeGiftCardCode,
  validateAmountCents,
} from '../validation.js'

/**
 * Runs `fn` and returns the `GiftCardError` it throws.
 *
 * @param fn - The call expected to throw.
 * @returns The thrown error.
 */
const thrown = (fn: () => unknown): GiftCardError => {
  try {
    fn()
  } catch (error) {
    if (error instanceof GiftCardError) return error
    throw error
  }
  throw new Error('expected a GiftCardError, but nothing was thrown')
}

/** Builds a one-character string from a code point (keeps invisible characters visible in source). */
const cp = (codePoint: number): string => String.fromCodePoint(codePoint)

describe('amounts', () => {
  it.each([1, 2500, 99, MAX_GIFT_CARD_AMOUNT_CENTS])('accepts %d cents', (amount) => {
    expect(isValidAmountCents(amount)).toBe(true)
    expect(validateAmountCents(amount)).toBe(amount)
  })

  it.each([
    ['zero', 0],
    ['negative zero', -0],
    ['a negative amount', -1],
    ['a float', 19.99],
    ['a half cent', 0.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['an unsafe integer', MAX_GIFT_CARD_AMOUNT_CENTS + 1],
    ['a numeric string', '2500'],
    ['a bigint', 2500n],
    ['null', null],
    ['undefined', undefined],
    ['an object', { valueOf: (): number => 2500 }],
  ])('rejects %s as invalid_amount', (_label, amount) => {
    expect(isValidAmountCents(amount)).toBe(false)
    const error = thrown(() => validateAmountCents(amount))
    expect(error.code).toBe('invalid_amount')
    expect(error.statusCode).toBe(400)
  })

  it('names the field and the bad value in the message', () => {
    expect(thrown(() => validateAmountCents(19.99)).message).toMatch(
      /^amountCents must be a positive whole number of cents .* got 19\.99\.$/,
    )
    expect(thrown(() => validateAmountCents('5', 'refund')).message).toMatch(
      /^refund must .* got a string\.$/,
    )
    expect(thrown(() => validateAmountCents(null)).message).toMatch(/got null\.$/)
  })
})

describe('normalizeGiftCardCode', () => {
  it.each([
    ['7KQM-3XWD-9TPA-HC4N-B2RF', '7KQM3XWD9TPAHC4NB2RF'],
    ['7kqm-3xwd-9tpa-hc4n-b2rf', '7KQM3XWD9TPAHC4NB2RF'],
    ['  7KQM 3XWD\t9TPA-HC4N - B2RF  ', '7KQM3XWD9TPAHC4NB2RF'],
    [`7KQM${cp(0xa0)}3XWD`, '7KQM3XWD'],
    ['abcd', 'ABCD'],
    ['A'.repeat(64), 'A'.repeat(64)],
  ])('normalizes %j to %s', (input, expected) => {
    expect(normalizeGiftCardCode(input)).toBe(expected)
  })

  it.each([
    ['an empty string', ''],
    ['only separators', ' - - '],
    ['too short', 'ABC'],
    ['too long', 'A'.repeat(65)],
    ['over the raw input limit', `ABCD${' '.repeat(MAX_GIFT_CARD_CODE_INPUT_LENGTH - 3)}`],
    ['punctuation', 'ABCD.EFGH'],
    ['SQL', "ABCD' OR '1'='1"],
    ['an underscore', 'ABCD_EFGH'],
    ['a German sharp s (upper-cases to SS)', `ABC${cp(0xdf)}`],
    ['a Turkish dotless i (upper-cases to I)', `ABC${cp(0x131)}`],
    ['a full-width letter', `ABC${cp(0xff21)}`],
    ['a zero-width space', `ABCD${cp(0x200b)}EFGH`],
    ['a NUL byte', `ABCD${cp(0)}EFGH`],
  ])('returns null for %s', (_label, input) => {
    expect(normalizeGiftCardCode(input)).toBeNull()
  })

  it.each([undefined, null, 1234, {}, ['ABCD']])('returns null for the non-string %j', (input) => {
    expect(normalizeGiftCardCode(input)).toBeNull()
  })
})

describe('normalizeCurrency', () => {
  it.each([
    ['USD', 'USD'],
    ['usd', 'USD'],
    ['eUr', 'EUR'],
  ])('upper-cases %s to %s', (input, expected) => {
    expect(normalizeCurrency(input)).toBe(expected)
  })

  it.each(['', 'US', 'USDT', 'U$D', ' USD', '840', null, undefined, 840])(
    'rejects %j as invalid_input',
    (input) => {
      const error = thrown(() => normalizeCurrency(input))
      expect(error.code).toBe('invalid_input')
      expect(error.message).toMatch(/^currency must be a three-letter ISO 4217 code/)
    },
  )
})
