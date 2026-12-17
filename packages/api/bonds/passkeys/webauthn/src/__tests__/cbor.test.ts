/**
 * Tests for the strict CBOR decoder and base64url helpers.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { fromBase64Url, toBase64Url } from '../base64url.js'
import { decodeCbor, decodeCborItem } from '../cbor.js'
import { type Encodable, encodeCbor } from './fake-authenticator.js'

const hex = (value: string): Buffer => Buffer.from(value.replace(/\s+/g, ''), 'hex')

describe('decodeCbor', () => {
  it.each([
    ['00', 0],
    ['17', 23],
    ['1818', 24],
    ['1903e8', 1000],
    ['1a000f4240', 1_000_000],
    ['1b001fffffffffffff', Number.MAX_SAFE_INTEGER],
    ['20', -1],
    ['3863', -100],
    ['390100', -257],
    ['f4', false],
    ['f5', true],
    ['f6', null],
    ['f7', undefined],
    ['6449455446', 'IETF'],
    ['62c3bc', 'ü'],
  ])('decodes RFC 8949 example %s', (input, expected) => {
    expect(decodeCbor(hex(input))).toEqual(expected)
  })

  it('decodes byte strings, arrays and nested maps', () => {
    const value: Encodable = new Map<number | string, Encodable>([
      ['fmt', 'packed'],
      [1, [1, -2, Buffer.from([1, 2, 3])]],
      [-3, new Map<number | string, Encodable>([['x', true]])],
    ])
    const decoded = decodeCbor(encodeCbor(value))
    expect(decoded).toEqual(
      new Map<number | string, unknown>([
        ['fmt', 'packed'],
        [1, [1, -2, new Uint8Array([1, 2, 3])]],
        [-3, new Map([['x', true]])],
      ]),
    )
  })

  it('reports where an embedded item ends', () => {
    const bytes = Buffer.concat([encodeCbor(new Map([[1, 2]])), Buffer.from([0xaa, 0xbb])])
    expect(decodeCborItem(bytes, 0)).toEqual({ value: new Map([[1, 2]]), end: 3 })
  })

  it.each([
    ['an empty input', ''],
    ['a truncated integer', '19 01'],
    ['a truncated byte string', '45 0102'],
    ['a truncated map', 'a2 01 02'],
    ['an indefinite-length array', '9f 01 ff'],
    ['an indefinite-length byte string', '5f 41 01 ff'],
    ['a reserved length', '1c'],
    ['a tag', 'c1 1a514b67b0'],
    ['a half float', 'f9 3c00'],
    ['a double float', 'fb 3ff199999999999a'],
    ['a simple value', 'f0'],
    ['an integer beyond 2^53', '1b 0020000000000000'],
    ['a duplicate map key', 'a2 01 01 01 02'],
    ['a byte-string map key', 'a1 41 01 01'],
    ['invalid UTF-8 text', '62 c328'],
    ['trailing bytes', '01 02'],
    ['an array count larger than the input', '9a 7fffffff 01'],
    ['a map count larger than the input', 'ba 7fffffff 01'],
  ])('refuses %s', (_label, input) => {
    expect(() => decodeCbor(hex(input))).toThrow(/Invalid CBOR/)
  })

  it('refuses nesting deeper than 16 levels', () => {
    expect(() => decodeCbor(Buffer.from([...Array(17).fill(0x81), 0x01]))).toThrow(/too deep/)
    expect(decodeCbor(Buffer.from([...Array(16).fill(0x81), 0x01]))).toBeDefined()
  })
})

describe('base64url helpers', () => {
  it('round-trips bytes without padding', () => {
    const bytes = Buffer.from([0xfb, 0xff, 0xfe, 0x00, 0x01])
    const encoded = toBase64Url(bytes)
    expect(encoded).toBe('-__-AAE')
    expect(fromBase64Url(encoded)).toEqual(bytes)
  })

  it('accepts correct padding', () => {
    expect(fromBase64Url('AQI=')).toEqual(Buffer.from([1, 2]))
    expect(fromBase64Url('AQ==')).toEqual(Buffer.from([1]))
  })

  it.each([
    ['a non-string', 42],
    ['standard base64 characters', 'ab+/'],
    ['whitespace', 'AQ ID'],
    ['an impossible length', 'AQIDB'],
    ['non-canonical trailing bits', 'AR'],
    ['wrong padding', 'AQI=='],
    ['padding in the middle', 'AQ=I'],
  ])('refuses %s', (_label, value) => {
    expect(fromBase64Url(value)).toBeUndefined()
  })
})
