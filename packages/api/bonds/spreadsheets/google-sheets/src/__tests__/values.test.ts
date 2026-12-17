/**
 * Tests for cell conversion and formula-injection neutralizing.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { sanitizeFormula } from '../index.js'
import { fromWireRows, toWireRows } from '../values.js'

describe('sanitizeFormula', () => {
  it.each([
    ['=', '=HYPERLINK("https://evil.example","x")'],
    ['+', '+1+1'],
    ['-', '-2+3'],
    ['@', '@SUM(A1:A3)'],
    ['tab', '\t=1+1'],
    ['carriage return', '\r=1+1'],
    ['line feed', '\n=1+1'],
    ['full-width =', `${String.fromCodePoint(0xff1d)}1+1`],
    ['full-width +', `${String.fromCodePoint(0xff0b)}1+1`],
    ['full-width -', `${String.fromCodePoint(0xff0d)}1+1`],
    ['full-width @', `${String.fromCodePoint(0xff20)}SUM(A1)`],
  ])('prefixes text starting with %s', (_label, value) => {
    expect(sanitizeFormula(value)).toBe(`'${value}`)
  })

  it.each(['Ada Lovelace', '', ' =1+1', "'=1+1", 'a=b', '100', 'x-1'])(
    'leaves %j unchanged',
    (value) => {
      expect(sanitizeFormula(value)).toBe(value)
    },
  )
})

describe('toWireRows', () => {
  it('keeps strings, finite numbers and booleans, and sends null as an empty string', () => {
    expect(
      toWireRows(
        [
          ['A-1001', 1200, true, null],
          [-0.5, false, '', '=1+1'],
        ],
        false,
        'writeRange',
      ),
    ).toEqual([
      ['A-1001', 1200, true, ''],
      [-0.5, false, '', '=1+1'],
    ])
  })

  it('sanitizes strings only when asked, never numbers', () => {
    expect(toWireRows([['=1+1', -5, '-5', 'ok']], true, 'appendRows')).toEqual([
      ["'=1+1", -5, "'-5", 'ok'],
    ])
  })

  it('returns new arrays and leaves the input untouched', () => {
    const input = [['=1+1']]
    const output = toWireRows(input, true, 'writeRange')

    expect(output).not.toBe(input)
    expect(input).toEqual([['=1+1']])
  })

  it.each([
    ['NaN', Number.NaN, /values\[0\]\[1\] is NaN: numbers must be finite/],
    ['Infinity', Number.POSITIVE_INFINITY, /values\[0\]\[1\] is Infinity/],
    ['undefined', undefined, /values\[0\]\[1\] is undefined: use null for an empty cell/],
    ['a Date', new Date(0), /values\[0\]\[1\] is a Date: write dates as text/],
    ['an object', { v: 1 }, /values\[0\]\[1\] is a object: cells must be a string/],
    ['a bigint', BigInt(1), /values\[0\]\[1\] is a bigint/],
  ])('names the cell holding %s', (_label, cell, message) => {
    expect(() => toWireRows([['ok', cell]], false, 'writeRange')).toThrow(TypeError)
    expect(() => toWireRows([['ok', cell]], false, 'writeRange')).toThrow(message)
  })

  it('reports a hole in a sparse row instead of sending a skipped cell', () => {
    const sparse: unknown[] = ['a']
    sparse[2] = 'c'
    expect(1 in sparse).toBe(false)

    expect(() => toWireRows([sparse], false, 'writeRange')).toThrow(
      /values\[0\]\[1\] is undefined: use null/,
    )
  })

  it('rejects values that are not rows', () => {
    expect(() => toWireRows('a,b', false, 'writeRange')).toThrow(
      /writeRange: values must be an array of rows/,
    )
    expect(() => toWireRows([['a'], 'b'], false, 'appendRows')).toThrow(
      /appendRows: values\[1\] must be an array of cells/,
    )
  })
})

describe('fromWireRows', () => {
  it('reads an absent values field as no rows', () => {
    expect(fromWireRows(undefined)).toEqual([])
  })

  it('turns empty cells into null and pads every row to the widest row', () => {
    expect(
      fromWireRows([['Order', 'Total', 'Paid'], ['A-1001', 1200], [], ['', 80.5, false]]),
    ).toEqual([
      ['Order', 'Total', 'Paid'],
      ['A-1001', 1200, null],
      [null, null, null],
      [null, 80.5, false],
    ])
  })

  it.each([
    ['not an array', { a: 1 }],
    ['a row that is not an array', [['a'], 'b']],
    ['an object cell', [[{ formattedValue: 'x' }]]],
    ['a non-finite number', [[Number.NaN]]],
  ])('returns undefined for %s', (_label, values) => {
    expect(fromWireRows(values)).toBeUndefined()
  })
})
