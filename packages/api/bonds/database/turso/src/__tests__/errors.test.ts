import { describe, expect, it } from 'vitest'

import { toSqliteErrorCode, TursoApiError, TursoProtocolError, TursoSqlError } from '../errors.js'

describe('toSqliteErrorCode', () => {
  it.each([
    // sqld sends the PRIMARY code and the specifics in the message.
    [
      'SQLITE_CONSTRAINT',
      'SQLite error: UNIQUE constraint failed: users.email',
      'SQLITE_CONSTRAINT_UNIQUE',
    ],
    [
      'SQLITE_CONSTRAINT',
      'SQLite error: NOT NULL constraint failed: users.name',
      'SQLITE_CONSTRAINT_NOTNULL',
    ],
    [
      'SQLITE_CONSTRAINT',
      'SQLite error: FOREIGN KEY constraint failed',
      'SQLITE_CONSTRAINT_FOREIGNKEY',
    ],
    [
      'SQLITE_CONSTRAINT',
      'SQLite error: CHECK constraint failed: qty > 0',
      'SQLITE_CONSTRAINT_CHECK',
    ],
    ['SQLITE_CONSTRAINT', 'PRIMARY KEY must be unique', 'SQLITE_CONSTRAINT_PRIMARYKEY'],
    ['SQLITE_CONSTRAINT', 'SQLite error: constraint failed', 'SQLITE_CONSTRAINT'],
    ['SQLITE_MISMATCH', 'SQLite error: datatype mismatch', 'SQLITE_MISMATCH'],
    ['SQLITE_UNKNOWN', 'SQLite error: UNIQUE constraint failed: t.id', 'SQLITE_CONSTRAINT_UNIQUE'],
    [undefined, 'UNIQUE constraint failed: t.id', 'SQLITE_CONSTRAINT_UNIQUE'],
    [undefined, 'datatype mismatch', 'SQLITE_MISMATCH'],
    // An already-extended code passes through; unrelated codes are untouched.
    [
      'SQLITE_CONSTRAINT_PRIMARYKEY',
      'UNIQUE constraint failed: t.id',
      'SQLITE_CONSTRAINT_PRIMARYKEY',
    ],
    ['SQLITE_BUSY', 'SQLite error: database is locked', 'SQLITE_BUSY'],
    ['SQL_PARSE_ERROR', 'SQL string could not be parsed: near "SELEC"', 'SQL_PARSE_ERROR'],
    ['SQL_INPUT_ERROR', 'SQL input error: no such table: t (at offset 14)', 'SQL_INPUT_ERROR'],
    ['SQLITE_BUSY', 'UNIQUE constraint failed (quoted in another error)', 'SQLITE_BUSY'],
    [undefined, 'something else', undefined],
  ])('maps (%s, %s) to %s', (code, message, expected) => {
    expect(toSqliteErrorCode(code, message)).toBe(expected)
  })
})

describe('TursoSqlError', () => {
  it('carries the mapped code, the raw code and the statement, never the values', () => {
    const sql = `INSERT INTO "users" ("id", "email")
      VALUES (?, ?)`
    const error = new TursoSqlError(
      { message: 'SQLite error: UNIQUE constraint failed: users.email', code: 'SQLITE_CONSTRAINT' },
      sql,
    )
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('TursoSqlError')
    expect(error.code).toBe('SQLITE_CONSTRAINT_UNIQUE')
    expect(error.hranaCode).toBe('SQLITE_CONSTRAINT')
    expect(error.sql).toBe(sql)
    expect(error.message).toBe(
      'SQLite error: UNIQUE constraint failed: users.email — in: INSERT INTO "users" ("id", "email") VALUES (?, ?)',
    )
    expect(error).not.toHaveProperty('statusCode')
  })

  it('caps a long statement in the message', () => {
    const error = new TursoSqlError({ message: 'boom', code: null }, `SELECT ${'x, '.repeat(500)}1`)
    expect(error.code).toBeUndefined()
    expect(error.message.length).toBeLessThan(220)
  })
})

describe('TursoApiError / TursoProtocolError', () => {
  it('prefers message, then error, then the raw text', () => {
    expect(new TursoApiError(400, { message: 'm', error: 'e' }, 'raw').message).toBe(
      'Turso API error 400: m',
    )
    expect(new TursoApiError(400, { error: 'e' }, 'raw').message).toBe('Turso API error 400: e')
    expect(new TursoApiError(400, undefined, '  raw  ').message).toBe('Turso API error 400: raw')
  })

  it('tags protocol errors with a stable code', () => {
    const error = new TursoProtocolError('no results')
    expect(error).toMatchObject({ name: 'TursoProtocolError', code: 'HRANA_PROTOCOL_ERROR' })
    expect(error.message).toContain('no results')
  })
})
