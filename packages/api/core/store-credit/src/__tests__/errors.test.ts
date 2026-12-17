/**
 * Tests for the tagged `GiftCardError`.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { GiftCardError, isGiftCardError } from '../errors.js'
import type { GiftCardErrorCode } from '../types.js'

describe('GiftCardError', () => {
  it.each<[GiftCardErrorCode, number]>([
    ['invalid_input', 400],
    ['invalid_amount', 400],
    ['not_found', 404],
    ['card_disabled', 409],
    ['card_expired', 409],
    ['insufficient_balance', 409],
    ['refund_exceeds_redeemed', 409],
    ['currency_mismatch', 409],
    ['idempotency_conflict', 409],
  ])('maps %s to HTTP %i with a giftCards.error.* errorKey', (code, status) => {
    const error = new GiftCardError(code, 'message')
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('GiftCardError')
    expect(error.code).toBe(code)
    expect(error.statusCode).toBe(status)
    expect(error.errorKey).toBe(`giftCards.error.${code}`)
    expect(error.message).toBe('message')
  })

  it('is a tagged error (numeric statusCode + string errorKey) for respondError()', () => {
    const error: unknown = new GiftCardError('not_found', 'Gift card not found.')
    expect(typeof (error as { statusCode?: unknown }).statusCode).toBe('number')
    expect(typeof (error as { errorKey?: unknown }).errorKey).toBe('string')
  })

  it('keeps the cause only when one is given', () => {
    const cause = new Error('db down')
    expect(new GiftCardError('invalid_input', 'x', { cause }).cause).toBe(cause)
    expect('cause' in new GiftCardError('invalid_input', 'x')).toBe(false)
  })
})

describe('isGiftCardError', () => {
  it('matches GiftCardError instances and rejects everything else', () => {
    expect(isGiftCardError(new GiftCardError('card_disabled', 'off'))).toBe(true)
    expect(isGiftCardError(new Error('plain'))).toBe(false)
    expect(isGiftCardError({ code: 'card_disabled', statusCode: 409 })).toBe(false)
    expect(isGiftCardError(null)).toBe(false)
  })

  it('filters by code when one is given', () => {
    const error = new GiftCardError('insufficient_balance', 'low')
    expect(isGiftCardError(error, 'insufficient_balance')).toBe(true)
    expect(isGiftCardError(error, 'not_found')).toBe(false)
  })
})
