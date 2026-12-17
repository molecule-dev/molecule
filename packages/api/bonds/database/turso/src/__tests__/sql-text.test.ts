import { describe, expect, it } from 'vitest'

import { convertPlaceholders, opensTransaction } from '../sql-text.js'

describe('convertPlaceholders', () => {
  it('converts $N to ? and reorders repeated and out-of-order values', () => {
    expect(
      convertPlaceholders('SELECT * FROM t WHERE a = $2 AND b = $1 AND c = $2', ['x', 'y']),
    ).toEqual({
      text: 'SELECT * FROM t WHERE a = ? AND b = ? AND c = ?',
      values: ['y', 'x', 'y'],
    })
  })

  it('leaves $N and ? inside literals, quoted identifiers and comments alone', () => {
    const sql = `SELECT '$1 ?' AS "q$2", [b$3] FROM t /* $4 ? */ WHERE id = $1 -- $5 ?`
    expect(convertPlaceholders(sql, [7])).toEqual({
      text: `SELECT '$1 ?' AS "q$2", [b$3] FROM t /* $4 ? */ WHERE id = ? -- $5 ?`,
      values: [7],
    })
  })

  it('passes ?-style values through and drops values for SQL with no placeholder', () => {
    expect(convertPlaceholders('SELECT ? , ?', [1, 2])).toEqual({
      text: 'SELECT ? , ?',
      values: [1, 2],
    })
    expect(convertPlaceholders('SELECT 1', [1])).toEqual({ text: 'SELECT 1', values: [] })
    expect(convertPlaceholders('SELECT $1')).toEqual({ text: 'SELECT ?', values: [] })
  })

  it('refuses mixed placeholder styles', () => {
    expect(() => convertPlaceholders('SELECT $1, ?', [1, 2])).toThrow(/either \$N or \?/)
  })

  it('refuses a $N with no value, as PostgreSQL does', () => {
    expect(() => convertPlaceholders('SELECT $1, $3', [1, 2])).toThrow(/names \$3 with no value/)
    expect(() => convertPlaceholders('SELECT $0', [1])).toThrow(/\$1-based/)
  })

  it('refuses a value no $N names, as PostgreSQL does', () => {
    expect(() => convertPlaceholders('SELECT $1', [1, 2, 3])).toThrow(
      /value 2, value 3 have no \$N placeholder/,
    )
    expect(() => convertPlaceholders('SELECT $1', [1, 2])).toThrow(/value 2 has no \$N placeholder/)
  })
})

describe('opensTransaction', () => {
  it.each([
    ['BEGIN', true],
    ['begin immediate', true],
    ['  BEGIN TRANSACTION;', true],
    ['/* note */ BEGIN', true],
    ['-- note\nSAVEPOINT a', true],
    ['SELECT 1', false],
    ['COMMIT', false],
    ["SELECT 'BEGIN'", false],
    ['BEGINNING', false],
    ['INSERT INTO begin_log VALUES (1)', false],
  ])('%j → %s', (sql, expected) => {
    expect(opensTransaction(sql)).toBe(expected)
  })
})
