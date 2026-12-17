/**
 * Tests for the typed impersonation error.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { ImpersonationError, isImpersonationError } from '../errors.js'
import type { ImpersonationErrorCode } from '../types.js'

describe('ImpersonationError', () => {
  it.each<[ImpersonationErrorCode, number]>([
    ['invalid_request', 400],
    ['reason_required', 400],
    ['reason_too_long', 400],
    ['invalid_ttl', 400],
    ['roles_required', 500],
    ['self_impersonation', 403],
    ['nested_impersonation', 403],
    ['protected_target', 403],
    ['actor_not_allowed', 403],
    ['audit_unavailable', 503],
  ])('maps %s to HTTP %i', (code, status) => {
    const error = new ImpersonationError(code, 'refused')

    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('ImpersonationError')
    expect(error.code).toBe(code)
    expect(error.httpStatus).toBe(status)
    expect(error.message).toBe('refused')
  })

  it('accepts an HTTP status override and a cause', () => {
    const cause = new Error('disk full')
    const error = new ImpersonationError('audit_unavailable', 'no audit', {
      httpStatus: 500,
      cause,
    })

    expect(error.httpStatus).toBe(500)
    expect(error.cause).toBe(cause)
  })

  it('has no cause unless one is given', () => {
    expect(new ImpersonationError('invalid_request', 'bad').cause).toBeUndefined()
  })
})

describe('isImpersonationError', () => {
  it('recognizes instances', () => {
    expect(isImpersonationError(new ImpersonationError('protected_target', 'no'))).toBe(true)
  })

  it('recognizes an error from a second copy of the package by name, code and status', () => {
    const foreign = Object.assign(new Error('no'), {
      name: 'ImpersonationError',
      code: 'self_impersonation',
      httpStatus: 403,
    })

    expect(isImpersonationError(foreign)).toBe(true)
  })

  it('rejects look-alikes with an unknown code or no status', () => {
    const unknownCode = Object.assign(new Error('x'), {
      name: 'ImpersonationError',
      code: 'toString',
      httpStatus: 403,
    })
    const noStatus = Object.assign(new Error('x'), {
      name: 'ImpersonationError',
      code: 'protected_target',
    })

    expect(isImpersonationError(unknownCode)).toBe(false)
    expect(isImpersonationError(noStatus)).toBe(false)
  })

  it('rejects other values', () => {
    expect(isImpersonationError(new Error('plain'))).toBe(false)
    expect(isImpersonationError({ name: 'ImpersonationError', code: 'invalid_request' })).toBe(
      false,
    )
    expect(isImpersonationError(null)).toBe(false)
    expect(isImpersonationError('ImpersonationError')).toBe(false)
  })
})
