/**
 * The Google Sheets implementation of `SpreadsheetsProvider`.
 *
 * @module
 */

import type {
  AppendRowsResult,
  CellValue,
  SheetMetadata,
  SpreadsheetMetadata,
  SpreadsheetsProvider,
  WriteRangeResult,
} from '@molecule/api-spreadsheets'

import { createTokenSource, parseServiceAccountJson } from './auth.js'
import { rangeSegment, sheetsRequest, spreadsheetPath } from './client.js'
import { failure, GoogleSheetsApiError, type HttpResult, isRecord } from './http.js'
import type {
  GoogleSheetsProviderOptions,
  GoogleSheetsValueInputOption,
  GoogleSheetsValueRenderOption,
} from './types.js'
import { fromWireRows, toWireRows } from './values.js'

/** The fields `getMetadata()` asks for — never the cell data. */
const METADATA_FIELDS =
  'spreadsheetId,properties.title,spreadsheetUrl,sheets.properties(sheetId,title,gridProperties(rowCount,columnCount))'

const VALUE_INPUT_OPTIONS: readonly GoogleSheetsValueInputOption[] = ['RAW', 'USER_ENTERED']

const VALUE_RENDER_OPTIONS: readonly GoogleSheetsValueRenderOption[] = [
  'UNFORMATTED_VALUE',
  'FORMATTED_VALUE',
  'FORMULA',
]

/**
 * Builds (and reports) the error for a 2xx response whose body is not what
 * the endpoint documents.
 * @param operation - The provider operation.
 * @param result - The response that could not be read.
 * @param what - What the body should have been (for the message).
 * @returns The error to throw.
 */
const invalidResponse = (
  operation: string,
  result: HttpResult,
  what: string,
): GoogleSheetsApiError =>
  failure(
    'GoogleSheetsInvalidResponse',
    new GoogleSheetsApiError(`Google Sheets ${operation} returned a body that is not ${what}`, {
      operation,
      status: result.status,
      body: result.body,
    }),
  )

/**
 * Reads a count from a response object. Google leaves zero counts out.
 * @param body - The response object.
 * @param key - The count's field.
 * @returns The count (`0` when absent), or `undefined` when it is not a non-negative integer.
 */
const countOf = (body: Record<string, unknown>, key: string): number | undefined => {
  const value = body[key]
  if (value === undefined) return 0
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

/**
 * Maps one sheet's properties. Google leaves a zero `sheetId` out.
 * @param sheet - One entry of the response's `sheets`.
 * @returns The sheet, or `undefined` when it is malformed.
 */
const toSheetMetadata = (sheet: unknown): SheetMetadata | undefined => {
  const properties = isRecord(sheet) ? sheet.properties : undefined
  if (!isRecord(properties)) return undefined
  const id = properties.sheetId ?? 0
  const title = properties.title ?? ''
  if (typeof id !== 'number' || !Number.isInteger(id) || typeof title !== 'string') return undefined
  const grid = properties.gridProperties
  if (grid !== undefined && !isRecord(grid)) return undefined
  const rowCount = grid?.rowCount
  const columnCount = grid?.columnCount
  return {
    id,
    title,
    ...(typeof rowCount === 'number' ? { rowCount } : {}),
    ...(typeof columnCount === 'number' ? { columnCount } : {}),
  }
}

/**
 * Maps a `spreadsheets.get` response.
 * @param body - The parsed response.
 * @returns The metadata, or `undefined` when the body is malformed.
 */
const toSpreadsheetMetadata = (body: unknown): SpreadsheetMetadata | undefined => {
  if (!isRecord(body) || typeof body.spreadsheetId !== 'string' || body.spreadsheetId === '') {
    return undefined
  }
  const properties = body.properties ?? {}
  if (!isRecord(properties)) return undefined
  const title = properties.title ?? ''
  if (typeof title !== 'string') return undefined
  const url = body.spreadsheetUrl
  if (url !== undefined && typeof url !== 'string') return undefined
  const rawSheets = body.sheets ?? []
  if (!Array.isArray(rawSheets)) return undefined
  const sheets: SheetMetadata[] = []
  for (const rawSheet of rawSheets as unknown[]) {
    const sheet = toSheetMetadata(rawSheet)
    if (!sheet) return undefined
    sheets.push(sheet)
  }
  return { id: body.spreadsheetId, title, ...(url ? { url } : {}), sheets }
}

/**
 * Checks the options, so a typo fails when the provider is created instead
 * of on the first call.
 * @param options - The options passed to `createProvider()`.
 * @throws {TypeError} When an option has the wrong type or value.
 * @throws {Error} When `serviceAccountJson` is not a usable service account key.
 */
const validateOptions = (options: GoogleSheetsProviderOptions): void => {
  const {
    accessToken,
    serviceAccountJson,
    oauth,
    sanitizeFormulas,
    valueInputOption,
    valueRenderOption,
  } = options
  if (
    accessToken !== undefined &&
    typeof accessToken !== 'function' &&
    (typeof accessToken !== 'string' || accessToken === '')
  ) {
    throw new TypeError('accessToken must be a non-empty access token or a function returning one')
  }
  if (serviceAccountJson !== undefined) {
    if (typeof serviceAccountJson !== 'string' || serviceAccountJson === '') {
      throw new TypeError('serviceAccountJson must be the service account key file contents')
    }
    parseServiceAccountJson(serviceAccountJson, 'The serviceAccountJson option')
  }
  if (oauth !== undefined) {
    const fields = isRecord(oauth)
      ? [oauth.clientId, oauth.clientSecret, oauth.refreshToken]
      : [undefined]
    if (fields.some((field) => typeof field !== 'string' || field === '')) {
      throw new TypeError(
        'oauth must hold non-empty clientId, clientSecret and refreshToken strings',
      )
    }
  }
  if (sanitizeFormulas !== undefined && typeof sanitizeFormulas !== 'boolean') {
    throw new TypeError('sanitizeFormulas must be true or false')
  }
  if (valueInputOption !== undefined && !VALUE_INPUT_OPTIONS.includes(valueInputOption)) {
    throw new TypeError(`valueInputOption must be one of ${VALUE_INPUT_OPTIONS.join(', ')}`)
  }
  if (valueRenderOption !== undefined && !VALUE_RENDER_OPTIONS.includes(valueRenderOption)) {
    throw new TypeError(`valueRenderOption must be one of ${VALUE_RENDER_OPTIONS.join(', ')}`)
  }
}

/**
 * Creates a Google Sheets provider. Unless credentials are passed here, they
 * are read from the environment on each call (`GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON`,
 * or `GOOGLE_SHEETS_CLIENT_ID` + `GOOGLE_SHEETS_CLIENT_SECRET` +
 * `GOOGLE_SHEETS_REFRESH_TOKEN`), never here.
 *
 * @param options - Credentials, formula sanitizing and value options.
 * @returns A provider implementing the `@molecule/api-spreadsheets` interface.
 * @throws {TypeError} When an option has the wrong type or value.
 * @throws {Error} When `serviceAccountJson` is not a usable service account key.
 */
export const createProvider = (options: GoogleSheetsProviderOptions = {}): SpreadsheetsProvider => {
  validateOptions(options)
  const tokens = createTokenSource(options)
  const sanitize = options.sanitizeFormulas ?? false
  const valueInputOption = options.valueInputOption ?? 'RAW'
  const valueRenderOption = options.valueRenderOption ?? 'UNFORMATTED_VALUE'

  return {
    name: 'google-sheets',

    async getMetadata(spreadsheetId: string): Promise<SpreadsheetMetadata> {
      const result = await sheetsRequest(
        {
          operation: 'getMetadata',
          method: 'GET',
          path: spreadsheetPath(spreadsheetId),
          query: { fields: METADATA_FIELDS },
        },
        tokens,
      )
      const metadata = toSpreadsheetMetadata(result.body)
      if (!metadata) throw invalidResponse('getMetadata', result, 'a spreadsheet')
      return metadata
    },

    async readRange(spreadsheetId: string, range: string): Promise<CellValue[][]> {
      const result = await sheetsRequest(
        {
          operation: 'readRange',
          method: 'GET',
          path: `${spreadsheetPath(spreadsheetId)}/values/${rangeSegment(range)}`,
          query: {
            majorDimension: 'ROWS',
            valueRenderOption,
            dateTimeRenderOption: 'FORMATTED_STRING',
          },
        },
        tokens,
      )
      const rows = isRecord(result.body) ? fromWireRows(result.body.values) : undefined
      if (!rows) throw invalidResponse('readRange', result, 'a value range')
      return rows
    },

    async writeRange(
      spreadsheetId: string,
      range: string,
      values: readonly (readonly CellValue[])[],
    ): Promise<WriteRangeResult> {
      const path = `${spreadsheetPath(spreadsheetId)}/values/${rangeSegment(range)}`
      const rows = toWireRows(values, sanitize, 'writeRange')
      if (rows.length === 0) return { updatedRows: 0, updatedCells: 0 }
      const result = await sheetsRequest(
        {
          operation: 'writeRange',
          method: 'PUT',
          path,
          query: { valueInputOption },
          body: { majorDimension: 'ROWS', values: rows },
        },
        tokens,
      )
      const body = isRecord(result.body) ? result.body : undefined
      const updatedRows = body && countOf(body, 'updatedRows')
      const updatedCells = body && countOf(body, 'updatedCells')
      if (updatedRows === undefined || updatedCells === undefined) {
        throw invalidResponse('writeRange', result, 'an update result')
      }
      return { updatedRows, updatedCells }
    },

    async appendRows(
      spreadsheetId: string,
      range: string,
      values: readonly (readonly CellValue[])[],
    ): Promise<AppendRowsResult> {
      const path = `${spreadsheetPath(spreadsheetId)}/values/${rangeSegment(range)}:append`
      const rows = toWireRows(values, sanitize, 'appendRows')
      if (rows.length === 0) return { updatedRows: 0 }
      const result = await sheetsRequest(
        {
          operation: 'appendRows',
          method: 'POST',
          path,
          query: { valueInputOption, insertDataOption: 'INSERT_ROWS' },
          body: { majorDimension: 'ROWS', values: rows },
        },
        tokens,
      )
      const updates = isRecord(result.body) ? (result.body.updates ?? {}) : undefined
      const updatedRows = isRecord(updates) ? countOf(updates, 'updatedRows') : undefined
      const updatedRange = isRecord(updates) ? updates.updatedRange : undefined
      if (
        updatedRows === undefined ||
        (updatedRange !== undefined && typeof updatedRange !== 'string')
      ) {
        throw invalidResponse('appendRows', result, 'an append result')
      }
      return { updatedRows, ...(updatedRange ? { updatedRange } : {}) }
    },

    async clearRange(spreadsheetId: string, range: string): Promise<void> {
      await sheetsRequest(
        {
          operation: 'clearRange',
          method: 'POST',
          path: `${spreadsheetPath(spreadsheetId)}/values/${rangeSegment(range)}:clear`,
          body: {},
        },
        tokens,
      )
    },
  }
}

/**
 * The Google Sheets provider with default options: credentials from the
 * environment, `RAW` writes, typed reads, no formula sanitizing. Use
 * `createProvider({ sanitizeFormulas: true })` when written text comes from
 * users.
 */
export const provider: SpreadsheetsProvider = createProvider()
