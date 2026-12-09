import { beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'
import { query, withTransaction } from '@molecule/api-database'

import { provider } from '../index.js'
import { matchExpression } from '../search.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))
vi.mock('@molecule/api-database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  query: vi.fn(),
  withTransaction: vi.fn(),
}))

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(withTransaction).mockImplementation((fn) => fn())
})

describe('FTS5 literal prefix expressions', () => {
  it.each([
    ['cat "OR" dog*', '"cat"* "OR"* "dog"*'],
    ['NEAR(a:b)^', '"NEAR"* "a"* "b"*'],
    ['a\u0000b', '"a"* "b"*'],
    ['!!!', '""'],
    ['555-123', '"555"* "123"*'],
  ])('quotes terms in %j', (input, expected) => {
    expect(matchExpression(input)).toBe(expected)
  })
})

describe('failure telemetry', () => {
  it.each([
    ['createIndex', () => provider.createIndex('i')],
    ['deleteIndex', () => provider.deleteIndex('i')],
    ['index', () => provider.index('i', '1', {})],
    ['getDocument', () => provider.getDocument('i', '1')],
    ['search', () => provider.search('i', { text: '' })],
    ['suggest', () => provider.suggest('i', 'a')],
    ['delete', () => provider.delete('i', '1')],
    ['bulkDelete', () => provider.bulkDelete('i', ['1'])],
  ] as const)('reports and rethrows the original %s error', async (operation, run) => {
    const error = new Error('disk error')
    vi.mocked(query).mockRejectedValueOnce(error)
    await expect(run()).rejects.toBe(error)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'search-sqlite',
      operation,
      error,
    })
  })

  it('reports individual batch errors and keeps processing subsequent documents', async () => {
    const error = new Error('constraint error')
    vi.mocked(query).mockRejectedValueOnce(error).mockResolvedValueOnce({ rows: [], rowCount: 1 })
    expect(
      await provider.bulkIndex('i', [
        { id: 'a', document: {} },
        { id: 'b', document: {} },
      ]),
    ).toEqual({ indexed: 1, failed: 1, errors: { a: 'SQLite rejected the document.' } })
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'search-sqlite',
      operation: 'bulkIndex',
      error,
    })
  })

  it('rejects and reports a batch commit failure', async () => {
    const error = new Error('commit failed')
    vi.mocked(withTransaction).mockRejectedValueOnce(error)
    await expect(provider.bulkIndex('i', [{ id: 'a', document: {} }])).rejects.toBe(error)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'search-sqlite',
      operation: 'bulkIndex',
      error,
    })
  })
})

describe('pagination', () => {
  it.each([
    { page: 0 },
    { perPage: -1 },
    { page: 1.5 },
    { perPage: Infinity },
    { page: Number.MAX_SAFE_INTEGER },
  ])('rejects invalid limits or offsets %j before querying SQLite', async (request) => {
    await expect(provider.search('i', { text: '', ...request })).rejects.toThrow(RangeError)
    expect(query).not.toHaveBeenCalled()
  })
  it('rejects negative suggestion limits', async () => {
    await expect(provider.suggest('i', 'q', { limit: -1 })).rejects.toThrow(RangeError)
  })
})
