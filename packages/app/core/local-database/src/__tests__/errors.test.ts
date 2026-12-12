import { describe, expect, it } from 'vitest'

import {
  describeError,
  fromWire,
  isQuotaError,
  LocalDbError,
  toLocalDbError,
  toWire,
} from '../errors.js'

describe('@molecule/app-local-database errors', () => {
  it('recognises browser quota errors', () => {
    expect(isQuotaError(new DOMException('full', 'QuotaExceededError'))).toBe(true)
    expect(isQuotaError(new DOMException('full', 'NS_ERROR_DOM_QUOTA_REACHED'))).toBe(true)
    expect(isQuotaError(new DOMException('no', 'SecurityError'))).toBe(false)
    expect(toLocalDbError(new DOMException('full', 'QuotaExceededError')).code).toBe(
      'quota-exceeded',
    )
  })

  it('maps SQLite SQLITE_FULL to quota-exceeded and other result codes to sql', () => {
    expect(toLocalDbError(new Error('database or disk is full'), 13)).toMatchObject({
      code: 'quota-exceeded',
      sqliteCode: 13,
    })
    // Extended codes preserve primary code in low byte (2067 = SQLITE_CONSTRAINT_UNIQUE).
    expect(toLocalDbError(new Error('UNIQUE constraint failed'), 2067)).toMatchObject({
      code: 'sql',
      sqliteCode: 2067,
    })
  })

  it('preserves existing LocalDbError instances and normalizes unknown throws', () => {
    const closed = new LocalDbError('closed', 'gone')
    expect(toLocalDbError(closed)).toBe(closed)
    expect(toLocalDbError('boom')).toMatchObject({ code: 'unknown', message: 'boom' })
    expect(describeError(new TypeError('bad arg'))).toBe('TypeError: bad arg')
  })

  it('round-trips cleanly across worker boundaries via toWire / fromWire', () => {
    const original = new LocalDbError('sql', 'no such table: x', { sqliteCode: 1 })
    const back = fromWire(structuredClone(toWire(original)))
    expect(back).toBeInstanceOf(LocalDbError)
    expect(back).toMatchObject({ code: 'sql', message: 'no such table: x', sqliteCode: 1 })
  })
})
