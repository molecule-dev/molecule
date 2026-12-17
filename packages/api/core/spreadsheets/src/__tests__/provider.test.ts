/**
 * Tests for the spreadsheets bond accessors, against the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as spreadsheets from '../index.js'
import {
  appendRows,
  BOND_TYPE,
  clearRange,
  getMetadata,
  getProvider,
  hasProvider,
  readRange,
  requireProvider,
  setProvider,
  writeRange,
} from '../provider.js'
import type { CellValue, SpreadsheetMetadata, SpreadsheetsProvider } from '../types.js'

const SPREADSHEET_ID = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'

const metadata: SpreadsheetMetadata = {
  id: SPREADSHEET_ID,
  title: 'Orders',
  url: `https://docs.google.com/spreadsheets/d/${SPREADSHEET_ID}/edit`,
  sheets: [{ id: 0, title: 'Orders', rowCount: 1000, columnCount: 26 }],
}

const rows: CellValue[][] = [
  ['A-1001', 'Ada Lovelace', 1200, true],
  ['A-1002', 'Alan Turing', 80.5, null],
]

const createMockProvider = (
  overrides: Partial<SpreadsheetsProvider> = {},
): SpreadsheetsProvider => ({
  name: 'mock',
  getMetadata: vi.fn<SpreadsheetsProvider['getMetadata']>().mockResolvedValue(metadata),
  readRange: vi.fn<SpreadsheetsProvider['readRange']>().mockResolvedValue(rows),
  writeRange: vi
    .fn<SpreadsheetsProvider['writeRange']>()
    .mockResolvedValue({ updatedRows: 2, updatedCells: 8 }),
  appendRows: vi
    .fn<SpreadsheetsProvider['appendRows']>()
    .mockResolvedValue({ updatedRows: 2, updatedRange: "'Orders'!A2:D3" }),
  clearRange: vi.fn<SpreadsheetsProvider['clearRange']>().mockResolvedValue(undefined),
  ...overrides,
})

describe('@molecule/api-spreadsheets provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'spreadsheets' bond type", () => {
    expect(BOND_TYPE).toBe('spreadsheets')
    const provider = createMockProvider()
    setProvider(provider)
    expect(bondGet(BOND_TYPE)).toBe(provider)
  })

  describe('when no provider is bonded', () => {
    it('hasProvider returns false', () => {
      expect(hasProvider()).toBe(false)
    })

    it('getProvider returns undefined instead of throwing', () => {
      expect(getProvider()).toBeUndefined()
    })

    it('requireProvider throws an error naming the spreadsheets bond', () => {
      expect(() => requireProvider()).toThrow(/spreadsheets/)
    })

    it('every convenience function rejects instead of resolving a fake result', async () => {
      await expect(getMetadata(SPREADSHEET_ID)).rejects.toThrow(/spreadsheets/)
      await expect(readRange(SPREADSHEET_ID, 'A1:B2')).rejects.toThrow(/spreadsheets/)
      await expect(writeRange(SPREADSHEET_ID, 'A1', [['x']])).rejects.toThrow(/spreadsheets/)
      await expect(appendRows(SPREADSHEET_ID, 'A:B', [['x']])).rejects.toThrow(/spreadsheets/)
      await expect(clearRange(SPREADSHEET_ID, 'A1:B2')).rejects.toThrow(/spreadsheets/)
    })

    it('validateBonds reports the missing spreadsheets bond at startup', () => {
      expect(() => validateBonds()).toThrow(/Missing required bond providers: .*spreadsheets/)
    })
  })

  describe('when a provider is bonded', () => {
    it('hasProvider, getProvider and requireProvider return it', () => {
      const provider = createMockProvider()
      setProvider(provider)

      expect(hasProvider()).toBe(true)
      expect(getProvider()).toBe(provider)
      expect(requireProvider()).toBe(provider)
      expect(requireProvider().name).toBe('mock')
    })

    it('satisfies validateBonds', () => {
      setProvider(createMockProvider())
      expect(() => validateBonds()).not.toThrow()
    })

    it('replaces the previous provider when bonded again', () => {
      const first = createMockProvider()
      const second = createMockProvider()
      setProvider(first)
      setProvider(second)

      expect(requireProvider()).toBe(second)
    })

    it('getMetadata passes the id and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(getMetadata(SPREADSHEET_ID)).resolves.toBe(metadata)
      expect(provider.getMetadata).toHaveBeenCalledTimes(1)
      expect(provider.getMetadata).toHaveBeenCalledWith(SPREADSHEET_ID)
    })

    it('readRange passes the id and range and returns the provider rows', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(readRange(SPREADSHEET_ID, "'Orders'!A2:D")).resolves.toBe(rows)
      expect(provider.readRange).toHaveBeenCalledWith(SPREADSHEET_ID, "'Orders'!A2:D")
    })

    it('writeRange passes the values unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const values = [['Order', 'Customer', 'Total', 'Paid']] as const

      await expect(writeRange(SPREADSHEET_ID, "'Orders'!A1:D1", values)).resolves.toEqual({
        updatedRows: 2,
        updatedCells: 8,
      })
      expect(provider.writeRange).toHaveBeenCalledWith(SPREADSHEET_ID, "'Orders'!A1:D1", values)
      expect(vi.mocked(provider.writeRange).mock.calls[0]?.[2]).toBe(values)
    })

    it('appendRows passes the values unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(appendRows(SPREADSHEET_ID, "'Orders'!A:D", rows)).resolves.toEqual({
        updatedRows: 2,
        updatedRange: "'Orders'!A2:D3",
      })
      expect(provider.appendRows).toHaveBeenCalledWith(SPREADSHEET_ID, "'Orders'!A:D", rows)
    })

    it('clearRange passes the id and range and resolves undefined', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(clearRange(SPREADSHEET_ID, "'Orders'!A2:D")).resolves.toBeUndefined()
      expect(provider.clearRange).toHaveBeenCalledWith(SPREADSHEET_ID, "'Orders'!A2:D")
    })

    it('propagates a provider error instead of resolving', async () => {
      const outage = new Error('Sheets unreachable')
      setProvider(
        createMockProvider({
          readRange: vi.fn<SpreadsheetsProvider['readRange']>().mockRejectedValue(outage),
        }),
      )

      await expect(readRange(SPREADSHEET_ID, 'A1:B2')).rejects.toBe(outage)
    })
  })
})

describe('@molecule/api-spreadsheets barrel', () => {
  it('exports exactly the documented runtime surface', () => {
    expect(Object.keys(spreadsheets).sort()).toEqual([
      'BOND_TYPE',
      'a1Range',
      'appendRows',
      'clearRange',
      'getMetadata',
      'getProvider',
      'hasProvider',
      'readRange',
      'requireProvider',
      'setProvider',
      'writeRange',
    ])
  })
})
