/**
 * Cell conversion between the `@molecule/api-spreadsheets` cell model and
 * the Sheets API wire format, plus formula-injection neutralizing.
 *
 * @module
 */

import type { CellValue } from '@molecule/api-spreadsheets'

/** A cell as the Sheets API takes it on write. */
export type WireCellValue = string | number | boolean

/**
 * First characters that make a spreadsheet app (Excel, LibreOffice, Sheets)
 * treat text as a formula, per OWASP's CSV injection guidance, plus a line
 * feed and the full-width forms of `=`, `+`, `-` and `@`.
 */
const FORMULA_TRIGGERS: ReadonlySet<string> = new Set([
  '=',
  '+',
  '-',
  '@',
  '\t',
  '\r',
  '\n',
  ...[0xff1d, 0xff0b, 0xff0d, 0xff20].map((codePoint) => String.fromCodePoint(codePoint)),
])

/**
 * Neutralizes spreadsheet formula injection: text that a spreadsheet app
 * would run as a formula gets a leading `'`, which keeps it text. Other text
 * is returned unchanged.
 *
 * @example
 * ```typescript
 * sanitizeFormula('=HYPERLINK("https://evil.example","x")') // "'=HYPERLINK(…)"
 * sanitizeFormula('Ada Lovelace') // 'Ada Lovelace'
 * ```
 * @param value - Text about to be written to a cell.
 * @returns The text, prefixed with `'` when it starts like a formula.
 */
export const sanitizeFormula = (value: string): string =>
  FORMULA_TRIGGERS.has(value.charAt(0)) ? `'${value}` : value

/**
 * Converts one cell for writing.
 * @param cell - The caller's cell.
 * @param sanitize - Whether to neutralize formula-like text.
 * @param where - The cell's position, for messages (e.g. `writeRange: values[2][0]`).
 * @returns The wire value (`null` becomes `''`, which empties the cell).
 * @throws {TypeError} When the cell is not a string, a finite number, a boolean or `null`.
 */
const toWireCell = (cell: unknown, sanitize: boolean, where: string): WireCellValue => {
  if (cell === null) return ''
  if (typeof cell === 'string') return sanitize ? sanitizeFormula(cell) : cell
  if (typeof cell === 'boolean') return cell
  if (typeof cell === 'number') {
    if (Number.isFinite(cell)) return cell
    throw new TypeError(`${where} is ${cell}: numbers must be finite`)
  }
  if (cell === undefined) {
    throw new TypeError(`${where} is undefined: use null for an empty cell`)
  }
  if (cell instanceof Date) {
    throw new TypeError(
      `${where} is a Date: write dates as text, e.g. date.toISOString().slice(0, 10)`,
    )
  }
  throw new TypeError(
    `${where} is a ${typeof cell}: cells must be a string, a finite number, a boolean or null`,
  )
}

/**
 * Converts caller rows for writing, checking every cell. Holes in sparse
 * arrays are reported, never sent (JSON would turn them into skipped cells).
 * @param values - The caller's rows.
 * @param sanitize - Whether to neutralize formula-like text.
 * @param operation - The provider operation, for messages.
 * @returns The rows in wire form.
 * @throws {TypeError} When `values` is not an array of arrays of valid cells.
 */
export const toWireRows = (
  values: unknown,
  sanitize: boolean,
  operation: string,
): WireCellValue[][] => {
  if (!Array.isArray(values)) {
    throw new TypeError(
      `${operation}: values must be an array of rows, e.g. [['A-1001', 1200, true]]`,
    )
  }
  return Array.from(values as unknown[], (row, rowIndex) => {
    if (!Array.isArray(row)) {
      throw new TypeError(
        `${operation}: values[${rowIndex}] must be an array of cells, e.g. ['A-1001', 1200, true]`,
      )
    }
    return Array.from(row as unknown[], (cell, cellIndex) =>
      toWireCell(cell, sanitize, `${operation}: values[${rowIndex}][${cellIndex}]`),
    )
  })
}

/**
 * Converts rows read from the Sheets API: `''` becomes `null`, and every row
 * is padded with `null` to the widest row.
 * @param values - The `values` field of a read response (absent for an empty range).
 * @returns The rows, or `undefined` when the field is not rows of cells.
 */
export const fromWireRows = (values: unknown): CellValue[][] | undefined => {
  if (values === undefined) return []
  if (!Array.isArray(values)) return undefined
  const rows: CellValue[][] = []
  let width = 0
  for (const row of values as unknown[]) {
    if (!Array.isArray(row)) return undefined
    const cells: CellValue[] = []
    for (const cell of row as unknown[]) {
      if (cell === '' || cell === null) cells.push(null)
      else if (typeof cell === 'string' || typeof cell === 'boolean') cells.push(cell)
      else if (typeof cell === 'number' && Number.isFinite(cell)) cells.push(cell)
      else return undefined
    }
    width = Math.max(width, cells.length)
    rows.push(cells)
  }
  for (const cells of rows) {
    while (cells.length < width) cells.push(null)
  }
  return rows
}
