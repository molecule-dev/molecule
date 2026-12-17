import { describe, expect, it } from 'vitest'

import { TursoProtocolError } from '../errors.js'
import type { HranaStmtResult } from '../types.js'
import { decodeValue, encodeValue, toQueryResult } from '../values.js'

describe('encodeValue', () => {
  it.each([
    [null, { type: 'null' }],
    [undefined, { type: 'null' }],
    [true, { type: 'integer', value: '1' }],
    [false, { type: 'integer', value: '0' }],
    [0, { type: 'integer', value: '0' }],
    [-0, { type: 'integer', value: '0' }],
    [42, { type: 'integer', value: '42' }],
    [-7, { type: 'integer', value: '-7' }],
    [Number.MAX_SAFE_INTEGER, { type: 'integer', value: '9007199254740991' }],
    [2 ** 60, { type: 'integer', value: '1152921504606846976' }],
    [2 ** 63, { type: 'float', value: 2 ** 63 }],
    [1.5, { type: 'float', value: 1.5 }],
    [9007199254740993n, { type: 'integer', value: '9007199254740993' }],
    ['hello', { type: 'text', value: 'hello' }],
    ['', { type: 'text', value: '' }],
    [new Date('2026-12-17T10:00:00.123Z'), { type: 'text', value: '2026-12-17T10:00:00.123Z' }],
    [
      { a: 1, b: [true] },
      { type: 'text', value: '{"a":1,"b":[true]}' },
    ],
    [['x', 2], { type: 'text', value: '["x",2]' }],
  ])('encodes %o', (input, expected) => {
    expect(encodeValue(input)).toEqual(expected)
  })

  it('encodes Buffer, a Uint8Array view and an ArrayBuffer as base64 blobs', () => {
    expect(encodeValue(Buffer.from('hi'))).toEqual({ type: 'blob', base64: 'aGk=' })
    const backing = new Uint8Array([0, 104, 105, 0])
    expect(encodeValue(backing.subarray(1, 3))).toEqual({ type: 'blob', base64: 'aGk=' })
    expect(encodeValue(new Uint8Array([104, 105]).buffer)).toEqual({ type: 'blob', base64: 'aGk=' })
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'refuses %s instead of storing a silent NULL',
    (value) => {
      expect(() => encodeValue(value)).toThrow(/SQLite has no NaN or Infinity/)
    },
  )

  it('refuses bigints outside the 64-bit range', () => {
    expect(encodeValue(2n ** 63n - 1n)).toEqual({ type: 'integer', value: '9223372036854775807' })
    expect(encodeValue(-(2n ** 63n))).toEqual({ type: 'integer', value: '-9223372036854775808' })
    expect(() => encodeValue(2n ** 63n)).toThrow(RangeError)
    expect(() => encodeValue(-(2n ** 63n) - 1n)).toThrow(RangeError)
  })

  it('refuses functions and symbols', () => {
    expect(() => encodeValue(() => 1)).toThrow(/Cannot bind a function/)
    expect(() => encodeValue(Symbol('s'))).toThrow(/Cannot bind a symbol/)
  })
})

describe('decodeValue', () => {
  it.each([
    [{ type: 'null' }, null],
    [{ type: 'integer', value: '42' }, 42],
    [{ type: 'integer', value: '-9007199254740991' }, -9007199254740991],
    [{ type: 'integer', value: '9007199254740993' }, '9007199254740993'],
    [{ type: 'float', value: 2.5 }, 2.5],
    [{ type: 'float', value: '2.5' }, 2.5],
    [{ type: 'text', value: 'x' }, 'x'],
  ])('decodes %o', (input, expected) => {
    expect(decodeValue(input)).toEqual(expected)
  })

  it('decodes a blob into a Buffer, with or without padding', () => {
    expect(decodeValue({ type: 'blob', base64: 'aGk=' })).toEqual(Buffer.from('hi'))
    expect(decodeValue({ type: 'blob', base64: 'aGk' })).toEqual(Buffer.from('hi'))
  })

  it.each([
    ['a non-object', 'x'],
    ['an unknown type', { type: 'date', value: 'x' }],
    ['an integer that is not a string', { type: 'integer', value: 1 }],
    ['an integer that is not decimal', { type: 'integer', value: '1e3' }],
    ['a float that is neither number nor string', { type: 'float', value: null }],
    ['text that is not a string', { type: 'text', value: 3 }],
    ['a blob without base64', { type: 'blob' }],
  ])('refuses %s', (_label, input) => {
    expect(() => decodeValue(input)).toThrow(TursoProtocolError)
  })
})

describe('toQueryResult', () => {
  const result = (overrides: Partial<HranaStmtResult>): HranaStmtResult => ({
    cols: [],
    rows: [],
    affected_row_count: 0,
    last_insert_rowid: null,
    ...overrides,
  })

  it('maps rows to objects and counts returned rows for a row-returning statement', () => {
    const out = toQueryResult(
      result({
        cols: [
          { name: 'id', decltype: 'TEXT' },
          { name: 'n', decltype: 'INTEGER' },
        ],
        rows: [
          [
            { type: 'text', value: 'a' },
            { type: 'integer', value: '1' },
          ],
          [{ type: 'text', value: 'b' }, { type: 'null' }],
        ],
        affected_row_count: 0,
      }),
    )
    expect(out).toEqual({
      rows: [
        { id: 'a', n: 1 },
        { id: 'b', n: null },
      ],
      rowCount: 2,
      fields: [{ name: 'id' }, { name: 'n' }],
      lastInsertRowid: null,
    })
  })

  it('reports the affected-row count and last rowid for a statement that returns no rows', () => {
    expect(toQueryResult(result({ affected_row_count: 3, last_insert_rowid: '17' }))).toEqual({
      rows: [],
      rowCount: 3,
      fields: [],
      lastInsertRowid: 17,
    })
    expect(
      toQueryResult(result({ last_insert_rowid: '9223372036854775807' })).lastInsertRowid,
    ).toBe('9223372036854775807')
  })

  it('counts zero rows for a RETURNING statement that matched nothing', () => {
    expect(
      toQueryResult(result({ cols: [{ name: 'id', decltype: null }], affected_row_count: 0 }))
        .rowCount,
    ).toBe(0)
  })

  it('reads BOOLEAN columns as booleans and JSON columns as parsed values, as the sqlite bond does', () => {
    const out = toQueryResult(
      result({
        cols: [
          { name: 'flag', decltype: 'BOOLEAN' },
          { name: 'other', decltype: ' bool ' },
          { name: 'data', decltype: 'JSONB' },
          { name: 'broken', decltype: 'JSON' },
          { name: 'count', decltype: 'INTEGER' },
        ],
        rows: [
          [
            { type: 'integer', value: '1' },
            { type: 'integer', value: '0' },
            { type: 'text', value: '{"tags":["a"]}' },
            { type: 'text', value: '{not json' },
            { type: 'integer', value: '1' },
          ],
        ],
      }),
    )
    expect(out.rows).toEqual([
      { flag: true, other: false, data: { tags: ['a'] }, broken: '{not json', count: 1 },
    ])
  })

  it('names an unnamed column by its index', () => {
    const out = toQueryResult(
      result({ cols: [{ name: null, decltype: null }], rows: [[{ type: 'integer', value: '5' }]] }),
    )
    expect(out.rows).toEqual([{ '0': 5 }])
  })

  it('refuses a row whose length does not match the columns', () => {
    expect(() =>
      toQueryResult(result({ cols: [{ name: 'a', decltype: null }], rows: [[]] })),
    ).toThrow(TursoProtocolError)
  })
})
