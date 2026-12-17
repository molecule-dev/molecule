/**
 * Spreadsheets core interface for molecule.dev.
 *
 * Defines the standard interface for spreadsheet providers (Google Sheets,
 * …): read a spreadsheet's tabs, read and overwrite cell ranges, append rows
 * to a table, and clear ranges. Use it to export app data to a sheet your
 * team already works in, or to read a sheet as a lightweight data source.
 * Bond a concrete provider such as
 * `@molecule/api-spreadsheets-google-sheets` with `setProvider()`.
 *
 * @example
 * ```typescript
 * import {
 *   a1Range,
 *   appendRows,
 *   clearRange,
 *   getMetadata,
 *   readRange,
 *   setProvider,
 *   writeRange,
 * } from '@molecule/api-spreadsheets'
 * import { provider } from '@molecule/api-spreadsheets-google-sheets'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // The id is the part of the sheet's URL between /d/ and /edit.
 * const spreadsheetId = process.env.ORDERS_SPREADSHEET_ID as string
 *
 * // List the tabs; ranges name a tab by its title.
 * const { sheets } = await getMetadata(spreadsheetId)
 * console.log(sheets.map((sheet) => sheet.title))
 *
 * // Write a header row. a1Range quotes the title, so any title works.
 * await writeRange(spreadsheetId, a1Range('Orders', 'A1:D1'), [
 *   ['Order', 'Customer', 'Total', 'Paid'],
 * ])
 *
 * // Add rows below the table: numbers as numbers, null for an empty cell.
 * await appendRows(spreadsheetId, a1Range('Orders', 'A:D'), [
 *   ['A-1001', 'Ada Lovelace', 1200, true],
 *   ['A-1002', 'Alan Turing', 80.5, null],
 * ])
 *
 * // Read it back: empty cells are null, every row has the same length.
 * const rows = await readRange(spreadsheetId, a1Range('Orders', 'A2:D'))
 * for (const [order, customer, total] of rows) console.log(order, customer, total)
 *
 * // Empty a block (formatting stays).
 * await clearRange(spreadsheetId, a1Range('Orders', 'A2:D'))
 * ```
 * @remarks
 * - **SERVER-ONLY.** Providers authenticate with secret credentials; call
 *   them from your API, never from client code. Never let a client choose
 *   the spreadsheet id or range it reads or writes without checking it is
 *   allowed to.
 * - **Ranges are A1 notation and name a sheet by its TITLE.** Build them with
 *   `a1Range(title, 'A1:C10')`: it quotes the title, so titles with spaces,
 *   punctuation or apostrophes (`Sales Q1`, `Ada's`) work. A range without
 *   a title reads or writes the FIRST sheet. `getMetadata()` lists the
 *   titles.
 * - **Cells are `string | number | boolean | null`.** On read an empty cell
 *   is `null` and every row is padded to the same length; trailing empty
 *   rows and columns are left out, so an empty range reads as `[]`. On write
 *   `null` empties a cell; numbers must be finite; pass numbers as numbers
 *   (`1200`, not `'1200'`) and dates as text (`'2026-12-17'`).
 * - **`writeRange()` overwrites from the range's top-left cell**; cells the
 *   rows do not reach keep their values. Writing more rows or columns than
 *   the range holds fails: give a range at least as big as the values, or
 *   just its top-left cell (`a1Range('Orders', 'A2')`).
 * - **`appendRows()` adds rows after the table found in the range and never
 *   overwrites**: use it for logs and exports that grow.
 * - **Failures throw** (not configured, no access, unknown spreadsheet or
 *   sheet, rate limited, network); nothing resolves a fake result. Spreadsheet
 *   sync is usually a side effect: catch and log it so an outage never fails
 *   your user's request, and retry it later.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './range.js'
export * from './types.js'
