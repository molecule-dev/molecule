/**
 * Tests for `MagicLinkError` and `isMagicLinkError`.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { isMagicLinkError, MagicLinkError } from '../errors.js'
import type { MagicLinkErrorCode } from '../types.js'

describe('MagicLinkError', () => {
  it.each<MagicLinkErrorCode>([
    'invalid_email',
    'invalid_redirect',
    'invalid_ttl',
    'invalid_input',
  ])('tags %s as a 400 with its errorKey', (code) => {
    const error = new MagicLinkError(code, 'Bad input.')

    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('MagicLinkError')
    expect(error.message).toBe('Bad input.')
    expect(error.code).toBe(code)
    expect(error.statusCode).toBe(400)
    expect(error.errorKey).toBe(`magicLink.error.${code}`)
  })

  it('keeps the cause when one is given and sets none otherwise', () => {
    const cause = new Error('driver')

    expect(new MagicLinkError('invalid_input', 'x', { cause }).cause).toBe(cause)
    expect(new MagicLinkError('invalid_input', 'x').cause).toBeUndefined()
    expect('cause' in new MagicLinkError('invalid_input', 'x', {})).toBe(false)
  })
})

describe('isMagicLinkError', () => {
  it('matches magic-link errors, optionally by code', () => {
    const error = new MagicLinkError('invalid_email', 'Enter a valid email address.')

    expect(isMagicLinkError(error)).toBe(true)
    expect(isMagicLinkError(error, 'invalid_email')).toBe(true)
    expect(isMagicLinkError(error, 'invalid_ttl')).toBe(false)
  })

  it('rejects other values', () => {
    expect(isMagicLinkError(new Error('x'))).toBe(false)
    expect(isMagicLinkError({ code: 'invalid_email', statusCode: 400 })).toBe(false)
    expect(isMagicLinkError(undefined)).toBe(false)
  })
})
