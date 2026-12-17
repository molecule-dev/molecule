/**
 * Tests for the tagged `ShortLinkError`.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { isShortLinkError, ShortLinkError } from '../errors.js'
import type { ShortLinkErrorCode } from '../types.js'

describe('ShortLinkError', () => {
  it.each<[ShortLinkErrorCode, number]>([
    ['invalid_target_url', 400],
    ['invalid_code', 400],
    ['reserved_code', 400],
    ['invalid_input', 400],
    ['code_taken', 409],
    ['not_found', 404],
  ])('maps %s to HTTP %i with a shortLinks.error.* errorKey', (code, status) => {
    const error = new ShortLinkError(code, 'message')
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('ShortLinkError')
    expect(error.code).toBe(code)
    expect(error.statusCode).toBe(status)
    expect(error.errorKey).toBe(`shortLinks.error.${code}`)
    expect(error.message).toBe('message')
  })

  it('is a tagged error (numeric statusCode + string errorKey) for respondError()', () => {
    const error: unknown = new ShortLinkError('not_found', 'Link not found.')
    expect(typeof (error as { statusCode?: unknown }).statusCode).toBe('number')
    expect(typeof (error as { errorKey?: unknown }).errorKey).toBe('string')
  })

  it('keeps the cause only when one is given', () => {
    const cause = new Error('db down')
    expect(new ShortLinkError('invalid_input', 'x', { cause }).cause).toBe(cause)
    expect('cause' in new ShortLinkError('invalid_input', 'x')).toBe(false)
  })
})

describe('isShortLinkError', () => {
  it('matches ShortLinkError instances and rejects everything else', () => {
    expect(isShortLinkError(new ShortLinkError('code_taken', 'taken'))).toBe(true)
    expect(isShortLinkError(new Error('plain'))).toBe(false)
    expect(isShortLinkError({ code: 'code_taken', statusCode: 409 })).toBe(false)
    expect(isShortLinkError(null)).toBe(false)
  })

  it('filters by code when one is given', () => {
    const error = new ShortLinkError('code_taken', 'taken')
    expect(isShortLinkError(error, 'code_taken')).toBe(true)
    expect(isShortLinkError(error, 'not_found')).toBe(false)
  })
})
