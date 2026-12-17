/**
 * Tests for Ably message payload encoding and decoding.
 */
import { describe, expect, it } from 'vitest'

import { decodeAblyData, encodeAblyData } from '../encoding.js'

describe('encodeAblyData', () => {
  it('sends no data for undefined and null', () => {
    expect(encodeAblyData(undefined)).toEqual({})
    expect(encodeAblyData(null)).toEqual({})
  })

  it('sends strings, object literals, arrays and null-prototype objects as they are', () => {
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 })
    expect(encodeAblyData('hello')).toEqual({ data: 'hello' })
    expect(encodeAblyData({ text: 'hi' })).toEqual({ data: { text: 'hi' } })
    expect(encodeAblyData([1, 2])).toEqual({ data: [1, 2] })
    expect(encodeAblyData(bare)).toEqual({ data: bare })
  })

  it('sends numbers, booleans, dates and class instances as JSON text', () => {
    /** A class instance, which Ably does not take as `data`. */
    class Point {
      /** Horizontal position. */
      x = 1
    }
    expect(encodeAblyData(42)).toEqual({ data: '42', encoding: 'json' })
    expect(encodeAblyData(false)).toEqual({ data: 'false', encoding: 'json' })
    expect(encodeAblyData(new Date('2026-01-02T03:04:05.000Z'))).toEqual({
      data: '"2026-01-02T03:04:05.000Z"',
      encoding: 'json',
    })
    expect(encodeAblyData(new Point())).toEqual({ data: '{"x":1}', encoding: 'json' })
  })

  it('sends bytes as base64', () => {
    expect(encodeAblyData(new Uint8Array([1, 2, 3]))).toEqual({
      data: 'AQID',
      encoding: 'base64',
    })
    expect(encodeAblyData(Buffer.from('hi'))).toEqual({ data: 'aGk=', encoding: 'base64' })
  })

  it('throws a TypeError for values JSON cannot write', () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(() => encodeAblyData(() => 1)).toThrow(TypeError)
    expect(() => encodeAblyData(Symbol('s'))).toThrow(TypeError)
    expect(() => encodeAblyData(10n)).toThrow('Realtime event data must be JSON-serializable.')
    expect(() => encodeAblyData(circular)).toThrow(TypeError)

    let thrown: unknown
    try {
      encodeAblyData(circular)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(TypeError)
    expect(thrown instanceof TypeError ? thrown.cause : undefined).toBeInstanceOf(Error)
  })
})

describe('decodeAblyData', () => {
  it('returns data with no encoding unchanged', () => {
    expect(decodeAblyData({ a: 1 }, undefined)).toEqual({ data: { a: 1 } })
    expect(decodeAblyData('text', '')).toEqual({ data: 'text' })
  })

  it('leaves out null and undefined data', () => {
    expect(decodeAblyData(undefined, undefined)).toEqual({})
    expect(decodeAblyData(null, undefined)).toEqual({})
  })

  it('parses json-encoded text', () => {
    expect(decodeAblyData('42', 'json')).toEqual({ data: 42 })
    expect(decodeAblyData('{"a":[1]}', 'json')).toEqual({ data: { a: [1] } })
  })

  it('undoes encodings right to left', () => {
    const payload = Buffer.from(JSON.stringify({ ok: true })).toString('base64')
    expect(decodeAblyData(payload, 'json/utf-8/base64')).toEqual({ data: { ok: true } })
    expect(decodeAblyData(Buffer.from('hé').toString('base64'), 'utf-8/base64')).toEqual({
      data: 'hé',
    })
    expect(decodeAblyData('already text', 'utf-8')).toEqual({ data: 'already text' })
  })

  it('returns bytes for base64 alone', () => {
    const { data, encoding } = decodeAblyData('AQID', 'base64')
    expect(encoding).toBeUndefined()
    expect(data).toBeInstanceOf(Uint8Array)
    expect(data instanceof Uint8Array ? [...data] : []).toEqual([1, 2, 3])
  })

  it('stops at an encoding it cannot undo and reports what is left', () => {
    const { data, encoding } = decodeAblyData('AQID', 'utf-8/cipher+aes-128-cbc/base64')
    expect(encoding).toBe('utf-8/cipher+aes-128-cbc')
    expect(data).toBeInstanceOf(Uint8Array)
  })

  it('hands over json text that does not parse with the encoding still listed', () => {
    expect(decodeAblyData('{not json', 'json')).toEqual({ data: '{not json', encoding: 'json' })
  })

  it('reads back what encodeAblyData wrote', () => {
    for (const value of [42, true, 'text', { a: 1 }, [1, 'two']]) {
      const wire = encodeAblyData(value)
      expect(decodeAblyData(wire.data, wire.encoding).data).toEqual(value)
    }
  })
})
