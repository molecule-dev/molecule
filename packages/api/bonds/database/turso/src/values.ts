/**
 * Conversion between JavaScript values and Hrana's JSON value encoding, and
 * between a Hrana statement result and the core `QueryResult`.
 *
 * The encoding side mirrors what the sqlite bond's `coerceSqliteParam` binds,
 * so a value written through this bond is stored exactly as the sqlite and D1
 * bonds store it: booleans as 0/1, dates as ISO-8601 text, objects and arrays
 * as JSON text, `undefined` as NULL.
 *
 * @module
 */

import { TursoProtocolError } from './errors.js'
import type { HranaStmtResult, HranaValue, TursoQueryResult } from './types.js'

/** SQLite integers are signed 64-bit. */
const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n

/**
 * Encodes a bigint as a Hrana integer, refusing values SQLite cannot store.
 * @param value - The bigint to encode.
 * @returns The Hrana integer value.
 */
function encodeBigInt(value: bigint): HranaValue {
  if (value < INT64_MIN || value > INT64_MAX) {
    throw new RangeError(
      `Cannot bind ${value} to a Turso statement: SQLite integers are 64-bit. Store it as text instead.`,
    )
  }
  return { type: 'integer', value: value.toString() }
}

/**
 * Encodes one bound parameter as a Hrana value.
 *
 * - `null` / `undefined` → NULL; booleans → integer 1/0 (SQLite has no boolean).
 * - Integral numbers → integer (so `LIMIT ?` and integer keys bind as integers);
 *   other finite numbers → float. `NaN` and `±Infinity` throw: SQLite has no such
 *   value and JSON cannot carry one, so the alternative is a silent NULL.
 * - bigint → integer (64-bit range checked); string → text; `Date` → ISO-8601 text.
 * - `Uint8Array` (including `Buffer`) and `ArrayBuffer` → blob.
 * - Any other object or array → JSON text, the form JSON columns are read back from.
 *
 * @param value - The JavaScript value to bind.
 * @returns The Hrana value to send.
 * @throws {TypeError} For a function, symbol or non-finite number.
 * @throws {RangeError} For a bigint outside SQLite's 64-bit integer range.
 */
export function encodeValue(value: unknown): HranaValue {
  if (value === null || value === undefined) return { type: 'null' }
  switch (typeof value) {
    case 'boolean':
      return { type: 'integer', value: value ? '1' : '0' }
    case 'number':
      if (!Number.isFinite(value)) {
        throw new TypeError(
          `Cannot bind ${value} to a Turso statement: SQLite has no NaN or Infinity. Bind null or a sentinel value instead.`,
        )
      }
      if (Number.isInteger(value) && Math.abs(value) < 2 ** 63) {
        return encodeBigInt(BigInt(value))
      }
      return { type: 'float', value }
    case 'bigint':
      return encodeBigInt(value)
    case 'string':
      return { type: 'text', value }
    case 'object':
      if (value instanceof Date) return { type: 'text', value: value.toISOString() }
      if (value instanceof Uint8Array) {
        return {
          type: 'blob',
          base64: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64'),
        }
      }
      if (value instanceof ArrayBuffer) {
        return { type: 'blob', base64: Buffer.from(value).toString('base64') }
      }
      return { type: 'text', value: JSON.stringify(value) }
    default:
      throw new TypeError(`Cannot bind a ${typeof value} to a Turso statement.`)
  }
}

/**
 * Decodes a Hrana integer string. Integers that fit in a JavaScript number come
 * back as numbers; larger ones come back as their exact decimal string (the way
 * the PostgreSQL driver returns `bigint` columns) rather than a silently rounded
 * number or a `bigint` that `JSON.stringify` refuses.
 *
 * @param text - The decimal string from the server.
 * @returns A number when exact, otherwise the decimal string.
 */
function decodeInteger(text: string): number | string {
  if (!/^-?\d+$/.test(text))
    throw new TursoProtocolError(`integer value "${text}" is not a decimal`)
  const number = Number(text)
  return Number.isSafeInteger(number) ? number : text
}

/**
 * Whether a value is a non-null object.
 * @param value - The value to test.
 * @returns `true` for a non-null object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/**
 * Decodes one Hrana value from a response into a JavaScript value: NULL →
 * `null`, integer → number (or exact decimal string beyond 2^53), float →
 * number, text → string, blob → `Buffer`.
 *
 * @param value - The value as it arrived in the response JSON.
 * @returns The JavaScript value.
 * @throws {TursoProtocolError} When the value is not a Hrana value.
 */
export function decodeValue(value: unknown): unknown {
  if (!isRecord(value)) throw new TursoProtocolError('a row value is not an object')
  switch (value.type) {
    case 'null':
      return null
    case 'integer':
      if (typeof value.value !== 'string') break
      return decodeInteger(value.value)
    case 'float':
      if (typeof value.value === 'number') return value.value
      if (typeof value.value === 'string') return Number(value.value)
      break
    case 'text':
      if (typeof value.value !== 'string') break
      return value.value
    case 'blob':
      if (typeof value.base64 !== 'string') break
      return Buffer.from(value.base64, 'base64')
    default:
      break
  }
  throw new TursoProtocolError(`unknown value ${JSON.stringify(value).slice(0, 80)}`)
}

/**
 * Converts a Hrana statement result into the pool's query result.
 *
 * Values round-trip like the sqlite bond's: a column DECLARED `BOOLEAN`/`BOOL`
 * reads 0/1 back as `false`/`true`, and a column declared `JSON`/`JSONB` reads
 * its text back as the parsed value (text that is not valid JSON is left as is).
 * `rowCount` is the number of rows returned for any statement that returns rows
 * (SELECT, `… RETURNING`, PRAGMA) and the affected-row count otherwise.
 *
 * @param result - The statement result from the server.
 * @returns The rows, row count, field names and last inserted rowid.
 * @throws {TursoProtocolError} When a row does not match the columns.
 */
export function toQueryResult<T = Record<string, unknown>>(
  result: HranaStmtResult,
): TursoQueryResult<T> {
  const names = result.cols.map((col, index) => col.name ?? String(index))
  const kinds = result.cols.map((col) => {
    const declared = (col.decltype ?? '').trim().toUpperCase()
    if (declared === 'BOOLEAN' || declared === 'BOOL') return 'boolean'
    if (declared === 'JSON' || declared === 'JSONB') return 'json'
    return 'plain'
  })
  const rows = result.rows.map((row) => {
    if (!Array.isArray(row) || row.length !== names.length) {
      throw new TursoProtocolError(
        `a row has ${String(row?.length)} values for ${names.length} columns`,
      )
    }
    const record: Record<string, unknown> = {}
    names.forEach((name, index) => {
      let value = decodeValue(row[index])
      if (kinds[index] === 'boolean' && typeof value === 'number') value = value !== 0
      if (kinds[index] === 'json' && typeof value === 'string') {
        try {
          value = JSON.parse(value)
        } catch (_error) {
          // Intentional: text in a JSON column that is not valid JSON is
          // returned as the stored string, exactly as the sqlite bond does.
        }
      }
      record[name] = value
    })
    return record
  })
  return {
    rows: rows as T[],
    rowCount: result.cols.length > 0 ? rows.length : result.affected_row_count,
    fields: names.map((name) => ({ name })),
    lastInsertRowid:
      result.last_insert_rowid === null ? null : decodeInteger(result.last_insert_rowid),
  }
}
