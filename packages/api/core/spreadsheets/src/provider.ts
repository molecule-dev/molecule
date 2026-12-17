/**
 * Spreadsheets bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-spreadsheets-google-sheets`) export a
 * `provider`; the application bonds it with `setProvider()` at startup and
 * calls the convenience functions (or `requireProvider()`).
 *
 * @module
 */

import {
  bond,
  expectBond,
  get as bondGet,
  isBonded,
  require as bondRequire,
} from '@molecule/api-bond'

import type {
  AppendRowsResult,
  CellValue,
  SpreadsheetMetadata,
  SpreadsheetsProvider,
  WriteRangeResult,
} from './types.js'

/** The bond category spreadsheets providers are registered under. */
export const BOND_TYPE = 'spreadsheets'
expectBond(BOND_TYPE)

/**
 * Registers a spreadsheets provider as the active singleton. Called once
 * during application startup with a bond package's `provider`.
 *
 * @param provider - The spreadsheets provider implementation to bond.
 */
export const setProvider = (provider: SpreadsheetsProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded spreadsheets provider, or `undefined` when none is
 * bonded. Use `requireProvider()` on paths that must reach the spreadsheet.
 *
 * @returns The bonded spreadsheets provider, or `undefined`.
 */
export const getProvider = (): SpreadsheetsProvider | undefined => {
  return bondGet<SpreadsheetsProvider>(BOND_TYPE)
}

/**
 * Checks whether a spreadsheets provider is currently bonded.
 *
 * @returns `true` if a spreadsheets provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded spreadsheets provider, throwing if none is bonded.
 *
 * @returns The bonded spreadsheets provider.
 * @throws {Error} If no spreadsheets provider has been bonded.
 */
export const requireProvider = (): SpreadsheetsProvider => {
  return bondRequire<SpreadsheetsProvider>(BOND_TYPE)
}

/**
 * Reads a spreadsheet's title, link and sheets (tabs) through the bonded
 * provider.
 *
 * @param spreadsheetId - The spreadsheet id.
 * @returns The spreadsheet's metadata.
 * @throws {Error} If no spreadsheets provider has been bonded or the provider could not answer.
 */
export const getMetadata = async (spreadsheetId: string): Promise<SpreadsheetMetadata> => {
  return requireProvider().getMetadata(spreadsheetId)
}

/**
 * Reads the values in an A1 range through the bonded provider. Empty cells
 * are `null` and every row has the same length.
 *
 * @param spreadsheetId - The spreadsheet id.
 * @param range - The A1 range, e.g. `a1Range('Orders', 'A1:D50')`.
 * @returns The rows of the range (`[]` when it is empty).
 * @throws {Error} If no spreadsheets provider has been bonded or the provider could not answer.
 */
export const readRange = async (spreadsheetId: string, range: string): Promise<CellValue[][]> => {
  return requireProvider().readRange(spreadsheetId, range)
}

/**
 * Overwrites the cells of an A1 range, from its top-left cell, through the
 * bonded provider. `null` empties a cell.
 *
 * @param spreadsheetId - The spreadsheet id.
 * @param range - The A1 range to write.
 * @param values - The rows to write.
 * @returns How many rows and cells changed.
 * @throws {Error} If no spreadsheets provider has been bonded or the provider rejected the write.
 */
export const writeRange = async (
  spreadsheetId: string,
  range: string,
  values: readonly (readonly CellValue[])[],
): Promise<WriteRangeResult> => {
  return requireProvider().writeRange(spreadsheetId, range, values)
}

/**
 * Adds rows after the last row of the table in an A1 range through the
 * bonded provider, never overwriting existing rows.
 *
 * @param spreadsheetId - The spreadsheet id.
 * @param range - The A1 range of the table, e.g. `a1Range('Orders', 'A:D')`.
 * @param values - The rows to add.
 * @returns How many rows were added and where they landed.
 * @throws {Error} If no spreadsheets provider has been bonded or the provider rejected the write.
 */
export const appendRows = async (
  spreadsheetId: string,
  range: string,
  values: readonly (readonly CellValue[])[],
): Promise<AppendRowsResult> => {
  return requireProvider().appendRows(spreadsheetId, range, values)
}

/**
 * Empties every cell in an A1 range (values only; formatting stays) through
 * the bonded provider.
 *
 * @param spreadsheetId - The spreadsheet id.
 * @param range - The A1 range to clear.
 * @throws {Error} If no spreadsheets provider has been bonded or the provider rejected the call.
 */
export const clearRange = async (spreadsheetId: string, range: string): Promise<void> => {
  return requireProvider().clearRange(spreadsheetId, range)
}
