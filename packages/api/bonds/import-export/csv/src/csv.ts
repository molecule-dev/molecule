/**
 * CSV parsing and formatting utilities.
 *
 * Handles RFC 4180 compliant CSV with proper quoting and escaping.
 *
 * @module
 */

/**
 * Parses a CSV string into an array of row objects using the header row as keys.
 *
 * @param text - The CSV text to parse.
 * @param delimiter - Field delimiter character. Defaults to `','`.
 * @param maxRows - The most data rows to read, the header not counted. A longer
 *   text is refused as soon as one row more has been read, so the rows it would
 *   add are never held. Unbounded when omitted.
 * @returns Array of parsed row objects keyed by header names.
 * @throws {Error} When the text has more than `maxRows` data rows.
 */
export const parseCSV = (
  text: string,
  delimiter = ',',
  maxRows = Number.POSITIVE_INFINITY,
): Record<string, string>[] => {
  const rows = parseRows(text.replace(/^\uFEFF/, ''), delimiter, maxRows)
  if (rows.length === 0) return []

  const headers = rows[0]
  const result: Record<string, string>[] = []

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]
    const obj: Record<string, string> = {}
    for (let j = 0; j < headers.length; j++) {
      obj[headers[j]] = row[j] ?? ''
    }
    result.push(obj)
  }

  return result
}

/**
 * Parses CSV text into a 2D array of field values.
 *
 * @param text - The CSV text to parse.
 * @param delimiter - Field delimiter character.
 * @param maxRows - The most data rows to read. Unbounded when infinite.
 * @returns 2D array of string values, the header row first.
 * @throws {Error} When a row past `maxRows` is reached.
 */
const parseRows = (text: string, delimiter: string, maxRows: number): string[][] => {
  const rows: string[][] = []
  let currentRow: string[] = []
  let currentField = ''
  let inQuotes = false
  let i = 0

  /** Keeps a row that holds anything, and refuses the text one row past the limit. */
  const push = (row: string[]): void => {
    if (!row.some((f) => f !== '')) return
    rows.push(row)
    if (rows.length > maxRows + 1) {
      throw new Error(
        `This CSV has more than ${maxRows} rows, and was not read past that. ` +
          'Pass a larger maxImportRows to the provider to import it.',
      )
    }
  }

  while (i < text.length) {
    const char = text[i]

    if (inQuotes) {
      if (char === '"') {
        if (i + 1 < text.length && text[i + 1] === '"') {
          currentField += '"'
          i += 2
          continue
        }
        inQuotes = false
        i++
        continue
      }
      currentField += char
      i++
      continue
    }

    if (char === '"') {
      inQuotes = true
      i++
      continue
    }

    if (char === delimiter) {
      currentRow.push(currentField)
      currentField = ''
      i++
      continue
    }

    if (char === '\r') {
      if (i + 1 < text.length && text[i + 1] === '\n') {
        i++
      }
      currentRow.push(currentField)
      currentField = ''
      push(currentRow)
      currentRow = []
      i++
      continue
    }

    if (char === '\n') {
      currentRow.push(currentField)
      currentField = ''
      push(currentRow)
      currentRow = []
      i++
      continue
    }

    currentField += char
    i++
  }

  // Final field/row
  currentRow.push(currentField)
  push(currentRow)

  return rows
}

/**
 * Escapes a single CSV field value using RFC 4180 rules.
 *
 * @param value - The value to escape.
 * @param delimiter - The delimiter to watch for.
 * @returns Escaped field string.
 */
const escapeField = (value: unknown, delimiter: string): string => {
  if (value === null || value === undefined) return ''
  let str = String(value)
  // CSV/formula injection (CWE-1236): a cell beginning with = + - @ (or a leading
  // tab/CR) is executed as a formula by Excel/Sheets/LibreOffice when the exported
  // file is opened, so untrusted free-text from the DataStore (e.g. a user-submitted
  // name) like `=HYPERLINK(...)` or `=cmd|...` would run. Prefix a single quote so the
  // spreadsheet treats it as literal text. Genuine numbers (typeof number, or a plain
  // numeric string) are left untouched so negative values aren't mangled.
  const isNumber =
    typeof value === 'number' || (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(str))
  if (!isNumber && /^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`
  }
  if (str.includes(delimiter) || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

/**
 * Formats an array of row objects into a CSV string.
 *
 * @param rows - Array of row objects to format.
 * @param columns - Optional ordered list of column names. Defaults to all keys of the first row.
 * @param delimiter - Field delimiter character. Defaults to `','`.
 * @returns CSV-formatted string.
 */
export const formatCSV = (
  rows: Record<string, unknown>[],
  columns?: string[],
  delimiter = ',',
): string => {
  if (rows.length === 0) return ''

  const headers = columns ?? Object.keys(rows[0])
  const lines = [headers.map((h) => escapeField(h, delimiter)).join(delimiter)]

  for (const row of rows) {
    const values = headers.map((h) => escapeField(row[h], delimiter))
    lines.push(values.join(delimiter))
  }

  return lines.join('\n')
}

/**
 * Escapes a value for safe inclusion in XML.
 *
 * @param val - The value to escape.
 * @returns XML-safe string.
 */
const escapeXml = (val: unknown): string => {
  const str = val === null || val === undefined ? '' : String(val)
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * Formats row objects as an XML Spreadsheet 2003 document (opens in Excel/LibreOffice).
 *
 * @param rows - Array of row objects to format.
 * @param columns - Optional ordered list of column names.
 * @returns XML Spreadsheet string.
 */
export const formatExcel = (rows: Record<string, unknown>[], columns?: string[]): string => {
  if (rows.length === 0) {
    return '<?xml version="1.0"?>\n<?mso-application progid="Excel.Sheet"?>\n<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="Sheet1"><Table></Table></Worksheet></Workbook>'
  }

  const headers = columns ?? Object.keys(rows[0])

  const headerRow = `<Row>${headers.map((h) => `<Cell><Data ss:Type="String">${escapeXml(h)}</Data></Cell>`).join('')}</Row>`

  const dataRows = rows.map((row) => {
    const cells = headers.map((h) => {
      const val = row[h]
      const type = typeof val === 'number' ? 'Number' : 'String'
      return `<Cell><Data ss:Type="${type}">${escapeXml(val)}</Data></Cell>`
    })
    return `<Row>${cells.join('')}</Row>`
  })

  return [
    '<?xml version="1.0"?>',
    '<?mso-application progid="Excel.Sheet"?>',
    '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">',
    '<Worksheet ss:Name="Sheet1">',
    '<Table>',
    headerRow,
    ...dataRows,
    '</Table>',
    '</Worksheet>',
    '</Workbook>',
  ].join('\n')
}
