import { describe, expect, it } from 'vitest'

import {
  describeBlobError,
  fromBlobWire,
  isBlobQuotaError,
  LocalBlobError,
  toBlobWire,
  toLocalBlobError,
} from '../errors.js'

describe('@molecule/app-local-blob-store errors', () => {
  it('recognises browser quota errors', () => {
    expect(isBlobQuotaError(new DOMException('full', 'QuotaExceededError'))).toBe(true)
    expect(isBlobQuotaError(new DOMException('full', 'NS_ERROR_DOM_QUOTA_REACHED'))).toBe(true)
    expect(isBlobQuotaError(new DOMException('no', 'SecurityError'))).toBe(false)
    expect(toLocalBlobError(new DOMException('full', 'QuotaExceededError')).code).toBe(
      'quota-exceeded',
    )
  })

  it('preserves LocalBlobError instances and normalizes unknown throws', () => {
    const err = new LocalBlobError('closed', 'Store is closed')
    expect(toLocalBlobError(err)).toBe(err)
    expect(toLocalBlobError('unexpected')).toMatchObject({
      code: 'unknown',
      message: 'unexpected',
    })
    expect(describeBlobError(new RangeError('out of range'))).toBe('RangeError: out of range')
  })

  it('round-trips across worker boundaries via toBlobWire / fromBlobWire', () => {
    const wire = structuredClone(toBlobWire(new LocalBlobError('quota-exceeded', 'disk full')))
    const restored = fromBlobWire(wire)
    expect(restored).toBeInstanceOf(LocalBlobError)
    expect(restored).toMatchObject({ code: 'quota-exceeded', message: 'disk full' })
  })
})
