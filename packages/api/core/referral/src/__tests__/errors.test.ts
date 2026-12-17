/**
 * Tests for `ReferralError` and `isReferralError`.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { isReferralError, ReferralError } from '../errors.js'
import type { ReferralErrorCode } from '../types.js'

const EXPECTED_STATUS: Record<ReferralErrorCode, number> = {
  invalid_input: 400,
  invalid_code: 400,
  code_taken: 409,
  code_not_found: 404,
  code_inactive: 410,
  code_expired: 410,
  code_exhausted: 410,
  self_referral: 400,
  already_attributed: 409,
  attribution_not_found: 404,
  invalid_transition: 409,
}

describe('ReferralError', () => {
  it.each(Object.entries(EXPECTED_STATUS) as [ReferralErrorCode, number][])(
    'tags %s with HTTP %i and an i18n key',
    (code, status) => {
      const error = new ReferralError(code, 'Readable message.')

      expect(error).toBeInstanceOf(Error)
      expect(error.name).toBe('ReferralError')
      expect(error.code).toBe(code)
      expect(error.statusCode).toBe(status)
      expect(error.errorKey).toBe(`referral.error.${code}`)
      expect(error.message).toBe('Readable message.')
    },
  )

  it('keeps the cause when one is given, and sets none otherwise', () => {
    const cause = new Error('driver failure')

    expect(new ReferralError('code_taken', 'Taken.', { cause }).cause).toBe(cause)
    expect('cause' in new ReferralError('code_taken', 'Taken.')).toBe(false)
  })
})

describe('isReferralError', () => {
  it('matches any ReferralError without a code', () => {
    expect(isReferralError(new ReferralError('self_referral', 'No.'))).toBe(true)
  })

  it('matches only the given code when one is passed', () => {
    const error = new ReferralError('already_attributed', 'Already referred.')

    expect(isReferralError(error, 'already_attributed')).toBe(true)
    expect(isReferralError(error, 'self_referral')).toBe(false)
  })

  it('rejects other values, including look-alike objects', () => {
    expect(isReferralError(new Error('plain'))).toBe(false)
    expect(isReferralError({ name: 'ReferralError', code: 'code_taken', statusCode: 409 })).toBe(
      false,
    )
    expect(isReferralError(null)).toBe(false)
    expect(isReferralError(undefined)).toBe(false)
  })
})
