/**
 * Tests for the documents bond accessors, against the real
 * `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as documents from '../index.js'
import {
  appendBlocks,
  archivePage,
  BOND_TYPE,
  createPage,
  getBlocks,
  getPage,
  getProvider,
  hasProvider,
  queryDatabase,
  requireProvider,
  search,
  setProvider,
  updatePage,
} from '../provider.js'
import type {
  CreatePageParams,
  DocumentBlock,
  DocumentPage,
  DocumentsProvider,
  QueryDatabaseOptions,
} from '../types.js'

const PARENT_ID = '1f2e3d4c-5b6a-4798-8a7b-6c5d4e3f2a1b'

const page: DocumentPage = {
  id: '59833787-2cf9-4fdf-8782-e53db20768a5',
  title: 'Weekly report',
  url: 'https://www.notion.so/Weekly-report-598337872cf94fdf8782e53db20768a5',
  parentId: PARENT_ID,
  archived: false,
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-02T10:00:00.000Z',
}

const block: DocumentBlock = {
  id: 'c02fc1d3-db8b-45c5-a222-27595b15aea7',
  type: 'paragraph',
  text: 'Signups are up 12%.',
}

/**
 * Builds a provider whose every method is a mock with a canned answer.
 * @param overrides - Methods to replace.
 * @returns The mock provider.
 */
const createMockProvider = (overrides: Partial<DocumentsProvider> = {}): DocumentsProvider => ({
  name: 'mock',
  getPage: vi.fn<DocumentsProvider['getPage']>().mockResolvedValue(page),
  createPage: vi.fn<DocumentsProvider['createPage']>().mockResolvedValue(page),
  updatePage: vi.fn<DocumentsProvider['updatePage']>().mockResolvedValue(page),
  archivePage: vi.fn<DocumentsProvider['archivePage']>().mockResolvedValue(undefined),
  getBlocks: vi
    .fn<DocumentsProvider['getBlocks']>()
    .mockResolvedValue({ blocks: [block], nextCursor: 'cursor-2' }),
  appendBlocks: vi.fn<DocumentsProvider['appendBlocks']>().mockResolvedValue([block]),
  search: vi
    .fn<DocumentsProvider['search']>()
    .mockResolvedValue({ items: [page], nextCursor: 'cursor-2' }),
  queryDatabase: vi.fn<NonNullable<DocumentsProvider['queryDatabase']>>().mockResolvedValue({
    items: [page],
  }),
  ...overrides,
})

describe('@molecule/api-documents provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'documents' bond type", () => {
    expect(BOND_TYPE).toBe('documents')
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

    it('requireProvider throws an error naming the documents bond', () => {
      expect(() => requireProvider()).toThrow(/documents/)
    })

    it('every convenience function rejects instead of resolving a fake result', async () => {
      await expect(getPage(page.id)).rejects.toThrow(/documents/)
      await expect(createPage({ parentId: PARENT_ID, title: 'x' })).rejects.toThrow(/documents/)
      await expect(updatePage(page.id, { title: 'y' })).rejects.toThrow(/documents/)
      await expect(archivePage(page.id)).rejects.toThrow(/documents/)
      await expect(getBlocks(page.id)).rejects.toThrow(/documents/)
      await expect(appendBlocks(page.id, [block])).rejects.toThrow(/documents/)
      await expect(search('report')).rejects.toThrow(/documents/)
      await expect(queryDatabase(PARENT_ID)).rejects.toThrow(/documents/)
    })

    it('validateBonds reports the missing documents bond at startup', () => {
      expect(() => validateBonds()).toThrow(/Missing required bond providers: .*documents/)
    })
  })

  describe('when a provider is bonded', () => {
    it('hasProvider, getProvider and requireProvider return it', () => {
      const provider = createMockProvider()
      setProvider(provider)

      expect(hasProvider()).toBe(true)
      expect(getProvider()).toBe(provider)
      expect(requireProvider()).toBe(provider)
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

    it('getPage passes the id and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(getPage(page.id)).resolves.toBe(page)
      expect(provider.getPage).toHaveBeenCalledTimes(1)
      expect(provider.getPage).toHaveBeenCalledWith(page.id)
    })

    it('getPage resolves null for a missing page', async () => {
      setProvider(
        createMockProvider({
          getPage: vi.fn<DocumentsProvider['getPage']>().mockResolvedValue(null),
        }),
      )

      await expect(getPage('missing')).resolves.toBeNull()
    })

    it('createPage passes the params unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const params: CreatePageParams = {
        parentId: PARENT_ID,
        parentType: 'database',
        title: 'Weekly report',
        properties: { Status: { status: { name: 'Draft' } } },
        blocks: [{ type: 'heading_2', text: 'Summary' }, { type: 'divider' }],
      }

      await expect(createPage(params)).resolves.toBe(page)
      expect(provider.createPage).toHaveBeenCalledTimes(1)
      expect(provider.createPage).toHaveBeenCalledWith(params)
    })

    it('updatePage passes the id and params unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(updatePage(page.id, { title: 'Final', archived: false })).resolves.toBe(page)
      expect(provider.updatePage).toHaveBeenCalledWith(page.id, { title: 'Final', archived: false })
    })

    it('archivePage passes the id and resolves undefined', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(archivePage(page.id)).resolves.toBeUndefined()
      expect(provider.archivePage).toHaveBeenCalledWith(page.id)
    })

    it('getBlocks passes the page id and options unchanged, including none', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(getBlocks(page.id, { limit: 50, cursor: 'cursor-1' })).resolves.toEqual({
        blocks: [block],
        nextCursor: 'cursor-2',
      })
      await getBlocks(page.id)
      expect(provider.getBlocks).toHaveBeenNthCalledWith(1, page.id, {
        limit: 50,
        cursor: 'cursor-1',
      })
      expect(provider.getBlocks).toHaveBeenNthCalledWith(2, page.id, undefined)
    })

    it('appendBlocks passes the page id and the same blocks array', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const blocks: readonly DocumentBlock[] = [{ type: 'paragraph', text: 'Update: shipped.' }]

      await expect(appendBlocks(page.id, blocks)).resolves.toEqual([block])
      expect(vi.mocked(provider.appendBlocks).mock.calls[0]?.[1]).toBe(blocks)
    })

    it('search passes the query and options unchanged, including none', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(search('report', { filter: 'page', limit: 10 })).resolves.toEqual({
        items: [page],
        nextCursor: 'cursor-2',
      })
      await search('')
      expect(provider.search).toHaveBeenNthCalledWith(1, 'report', { filter: 'page', limit: 10 })
      expect(provider.search).toHaveBeenNthCalledWith(2, '', undefined)
    })

    it('queryDatabase passes the database id and options unchanged', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const options: QueryDatabaseOptions = {
        filter: { property: 'Status', status: { equals: 'Done' } },
        sorts: [{ timestamp: 'last_edited_time', direction: 'descending' }],
        limit: 25,
      }

      await expect(queryDatabase(PARENT_ID, options)).resolves.toEqual({ items: [page] })
      expect(provider.queryDatabase).toHaveBeenCalledWith(PARENT_ID, options)
    })

    it('queryDatabase calls the provider as a method, keeping its this', async () => {
      const calls: unknown[] = []
      const provider: DocumentsProvider = {
        ...createMockProvider(),
        name: 'stateful',
        async queryDatabase(this: DocumentsProvider) {
          calls.push(this)
          return { items: [] }
        },
      }
      setProvider(provider)

      await queryDatabase(PARENT_ID)
      expect(calls).toEqual([provider])
    })

    it('queryDatabase throws a clear error when the provider has no databases', async () => {
      const provider = createMockProvider({ name: 'flat' })
      delete provider.queryDatabase
      setProvider(provider)

      await expect(queryDatabase(PARENT_ID)).rejects.toThrow(
        "The bonded documents provider 'flat' does not support queryDatabase()",
      )
    })

    it('propagates a provider error instead of resolving', async () => {
      const outage = new Error('documents provider unreachable')
      setProvider(
        createMockProvider({
          createPage: vi.fn<DocumentsProvider['createPage']>().mockRejectedValue(outage),
          archivePage: vi.fn<DocumentsProvider['archivePage']>().mockRejectedValue(outage),
        }),
      )

      await expect(createPage({ parentId: PARENT_ID, title: 'x' })).rejects.toBe(outage)
      await expect(archivePage(page.id)).rejects.toBe(outage)
    })

    it('each delegate calls the provider bonded at call time, not at import time', async () => {
      const first = createMockProvider()
      const second = createMockProvider()
      setProvider(first)
      await getPage(page.id)
      setProvider(second)
      await getPage(page.id)

      expect(first.getPage).toHaveBeenCalledTimes(1)
      expect(second.getPage).toHaveBeenCalledTimes(1)
    })
  })
})

describe('@molecule/api-documents barrel', () => {
  it('exports exactly the documented runtime surface', () => {
    expect(Object.keys(documents).sort()).toEqual([
      'BOND_TYPE',
      'appendBlocks',
      'archivePage',
      'createPage',
      'getBlocks',
      'getPage',
      'getProvider',
      'hasProvider',
      'queryDatabase',
      'requireProvider',
      'search',
      'setProvider',
      'updatePage',
    ])
  })
})
