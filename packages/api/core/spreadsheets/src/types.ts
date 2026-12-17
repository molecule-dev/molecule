/**
 * Type definitions for the spreadsheets core interface.
 *
 * @module
 */

/**
 * One cell's value.
 *
 * On READ, an empty cell is `null`, numbers and booleans come back typed, and
 * everything else is a string (dates as their displayed text).
 *
 * On WRITE, `null` empties the cell. Numbers must be finite. Pass numbers as
 * numbers, not numeric strings: `1200`, not `'1200'`.
 */
export type CellValue = string | number | boolean | null

/**
 * One sheet (tab) inside a spreadsheet.
 */
export interface SheetMetadata {
  /**
   * The provider's sheet id (Google Sheets: the numeric `sheetId`, the
   * `#gid=` part of the sheet's URL). Ranges name a sheet by `title`, never
   * by this id.
   */
  id: string | number
  /** The tab title, the name ranges use (`a1Range('Sales Q1', 'A1:C10')`). */
  title: string
  /** Rows in the sheet's grid, when the provider reports it. */
  rowCount?: number
  /** Columns in the sheet's grid, when the provider reports it. */
  columnCount?: number
}

/**
 * A spreadsheet (a file holding one or more sheets).
 */
export interface SpreadsheetMetadata {
  /** The spreadsheet id passed to every call (Google Sheets: the part of the URL between `/d/` and `/edit`). */
  id: string
  /** The spreadsheet's title. */
  title: string
  /** A link that opens the spreadsheet, when the provider reports one. */
  url?: string
  /** The sheets (tabs), in display order. */
  sheets: SheetMetadata[]
}

/**
 * What `writeRange()` changed.
 */
export interface WriteRangeResult {
  /** Rows that received at least one value. */
  updatedRows: number
  /** Cells written, including cells emptied with `null`. */
  updatedCells: number
}

/**
 * What `appendRows()` added.
 */
export interface AppendRowsResult {
  /** Rows appended. */
  updatedRows: number
  /** The A1 range the new rows landed in (e.g. `'Orders'!A42:D43`), when the provider reports it. */
  updatedRange?: string
}

/**
 * A spreadsheets provider (Google Sheets, …).
 *
 * Every `range` is A1 notation: `'Sheet title'!A1:C10` (a block),
 * `'Sheet title'!A:C` (whole columns), or `'Sheet title'` (the whole sheet).
 * Build ranges with `a1Range(sheetTitle, cells)` so sheet titles with spaces
 * or punctuation are quoted correctly. A range without a sheet title means
 * the FIRST sheet.
 *
 * Rows are arrays of cells, top to bottom; each row lists its cells left to
 * right starting at the range's first column.
 */
export interface SpreadsheetsProvider {
  /** The provider's name (e.g. `'google-sheets'`). */
  readonly name: string

  /**
   * Reads the spreadsheet's title, link and sheets (tabs).
   *
   * @param spreadsheetId - The spreadsheet id.
   * @returns The spreadsheet's metadata.
   */
  getMetadata(spreadsheetId: string): Promise<SpreadsheetMetadata>

  /**
   * Reads the values in a range. Every row has the same length (short rows
   * are padded with `null`); trailing empty rows and columns are left out,
   * so an empty range reads as `[]`.
   *
   * @param spreadsheetId - The spreadsheet id.
   * @param range - The A1 range to read.
   * @returns The rows of the range.
   */
  readRange(spreadsheetId: string, range: string): Promise<CellValue[][]>

  /**
   * Overwrites the cells of a range, starting at its top-left cell. `null`
   * empties a cell; cells the rows do not reach are left unchanged.
   *
   * @param spreadsheetId - The spreadsheet id.
   * @param range - The A1 range to write (its top-left cell is where row 0, cell 0 goes).
   * @param values - The rows to write.
   * @returns How many rows and cells changed.
   */
  writeRange(
    spreadsheetId: string,
    range: string,
    values: readonly (readonly CellValue[])[],
  ): Promise<WriteRangeResult>

  /**
   * Adds rows after the last row of the table found in `range`, never
   * overwriting existing rows.
   *
   * @param spreadsheetId - The spreadsheet id.
   * @param range - The A1 range of the table to append to (e.g. `a1Range('Orders', 'A:D')`).
   * @param values - The rows to add.
   * @returns How many rows were added and where they landed.
   */
  appendRows(
    spreadsheetId: string,
    range: string,
    values: readonly (readonly CellValue[])[],
  ): Promise<AppendRowsResult>

  /**
   * Empties every cell in a range (values only; formatting stays).
   *
   * @param spreadsheetId - The spreadsheet id.
   * @param range - The A1 range to clear.
   */
  clearRange(spreadsheetId: string, range: string): Promise<void>
}
