/**
 * A1 range helper.
 *
 * @module
 */

/**
 * Builds an A1 range on a named sheet, quoting the title so any title works
 * (spaces, punctuation, apostrophes, or a title that looks like a cell such
 * as `Q1`).
 *
 * @example
 * ```typescript
 * a1Range('Orders', 'A2:D')       // "'Orders'!A2:D"
 * a1Range('Sales Q1', 'A1:C10')   // "'Sales Q1'!A1:C10"
 * a1Range("Ada's sheet", 'B:B')   // "'Ada''s sheet'!B:B"
 * a1Range('Orders')               // "'Orders'" (the whole sheet)
 * ```
 * @param sheetTitle - The sheet (tab) title exactly as shown, e.g. from `getMetadata()`.
 * @param cells - The cell part without a sheet title (`'A1:C10'`, `'A:C'`, `'2:5'`); omit it for the whole sheet.
 * @returns The quoted range.
 * @throws {TypeError} When `sheetTitle` is empty, or `cells` is empty, holds whitespace or already names a sheet.
 */
export function a1Range(sheetTitle: string, cells?: string): string {
  if (typeof sheetTitle !== 'string' || sheetTitle === '') {
    throw new TypeError('a1Range: sheetTitle must be the non-empty title of a sheet')
  }
  const quoted = `'${sheetTitle.replaceAll("'", "''")}'`
  if (cells === undefined) return quoted
  if (typeof cells !== 'string' || cells === '' || /\s/.test(cells)) {
    throw new TypeError(
      `a1Range: cells must be a cell range such as 'A1:C10' (got ${JSON.stringify(cells)})`,
    )
  }
  if (cells.includes('!')) {
    throw new TypeError(
      `a1Range: cells must not name a sheet; pass the title as the first argument and only the cells ('A1:C10') here (got ${JSON.stringify(cells)})`,
    )
  }
  return `${quoted}!${cells}`
}
