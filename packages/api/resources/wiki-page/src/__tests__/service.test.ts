const {
  mockCount,
  mockCreate,
  mockDeleteById,
  mockFindById,
  mockFindMany,
  mockFindOne,
  mockUpdateById,
  mockUpdateMany,
  mockHasSearch,
  mockIndex,
  mockCreateIndex,
  mockDeleteDocument,
} = vi.hoisted(() => ({
  mockCount: vi.fn(),
  mockCreate: vi.fn(),
  mockDeleteById: vi.fn(),
  mockFindById: vi.fn(),
  mockFindMany: vi.fn(),
  mockFindOne: vi.fn(),
  mockUpdateById: vi.fn(),
  mockUpdateMany: vi.fn(),
  mockHasSearch: vi.fn(),
  mockIndex: vi.fn(),
  mockCreateIndex: vi.fn(),
  mockDeleteDocument: vi.fn(),
}))

vi.mock('@molecule/api-database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  count: mockCount,
  create: mockCreate,
  deleteById: mockDeleteById,
  findById: mockFindById,
  findMany: mockFindMany,
  findOne: mockFindOne,
  updateById: mockUpdateById,
  updateMany: mockUpdateMany,
}))

vi.mock('@molecule/api-search', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hasProvider: mockHasSearch,
  index: mockIndex,
  createIndex: mockCreateIndex,
  deleteDocument: mockDeleteDocument,
}))

import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  countPagesInSpace,
  createPage,
  deletePage,
  getAccessibleSpace,
  getBreadcrumbs,
  getPageById,
  getPageBySlug,
  InvalidWikiParentError,
  listPagesInSpace,
  updatePage,
  WikiSlugConflictError,
} from '../service.js'
import type { WikiPageRow, WikiSpaceRow } from '../types.js'

function makePage(overrides: Partial<WikiPageRow> = {}): WikiPageRow {
  return {
    id: 'p-1',
    space_id: 'sp-1',
    parent_id: null,
    slug: 'home',
    title: 'Home',
    body: '# hello',
    position: 0,
    is_published: false,
    created_at: '2026-05-13T08:00:00.000Z',
    updated_at: '2026-05-13T08:00:00.000Z',
    ...overrides,
  }
}

function makeSpace(overrides: Partial<WikiSpaceRow> = {}): WikiSpaceRow {
  return {
    id: 'sp-1',
    owner_id: 'user-1',
    is_public: false,
    ...overrides,
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  mockHasSearch.mockReturnValue(false) // default off — search is decorative
})

describe('getAccessibleSpace', () => {
  it('returns null for missing space', async () => {
    mockFindById.mockResolvedValue(null)
    expect(await getAccessibleSpace('sp-1', 'user-1')).toBeNull()
  })

  it('returns null for private space owned by someone else', async () => {
    mockFindById.mockResolvedValue(makeSpace({ owner_id: 'other', is_public: false }))
    expect(await getAccessibleSpace('sp-1', 'user-1')).toBeNull()
  })

  it('returns the space for its owner', async () => {
    mockFindById.mockResolvedValue(makeSpace())
    const out = await getAccessibleSpace('sp-1', 'user-1')
    expect(out?.id).toBe('sp-1')
  })

  it('returns a public space even when caller is not owner', async () => {
    mockFindById.mockResolvedValue(makeSpace({ owner_id: 'other', is_public: true }))
    const out = await getAccessibleSpace('sp-1', 'user-1')
    expect(out?.id).toBe('sp-1')
  })
})

describe('listPagesInSpace', () => {
  it('scopes by space_id', async () => {
    mockFindMany.mockResolvedValue([])
    await listPagesInSpace('sp-1')
    expect(mockFindMany.mock.calls[0][1].where).toEqual([
      { field: 'space_id', operator: '=', value: 'sp-1' },
    ])
  })

  it('parent_id=null uses is_null operator (find root pages)', async () => {
    mockFindMany.mockResolvedValue([])
    await listPagesInSpace('sp-1', { parent_id: null })
    const where = mockFindMany.mock.calls[0][1].where
    expect(where).toContainEqual({ field: 'parent_id', operator: 'is_null' })
  })

  it('parent_id="x" uses equality (find children of x)', async () => {
    mockFindMany.mockResolvedValue([])
    await listPagesInSpace('sp-1', { parent_id: 'p-parent' })
    const where = mockFindMany.mock.calls[0][1].where
    expect(where).toContainEqual({ field: 'parent_id', operator: '=', value: 'p-parent' })
  })

  it('parent_id undefined adds no parent filter (returns all pages)', async () => {
    mockFindMany.mockResolvedValue([])
    await listPagesInSpace('sp-1')
    const where = mockFindMany.mock.calls[0][1].where
    expect(where.some((c: { field: string }) => c.field === 'parent_id')).toBe(false)
  })

  it('is_published filter applied only when boolean', async () => {
    mockFindMany.mockResolvedValue([])
    await listPagesInSpace('sp-1', { is_published: true })
    const where = mockFindMany.mock.calls[0][1].where
    expect(where).toContainEqual({ field: 'is_published', operator: '=', value: true })
  })

  it('orders by position, creation time, and id', async () => {
    mockFindMany.mockResolvedValue([])
    await listPagesInSpace('sp-1')
    expect(mockFindMany.mock.calls[0][1].orderBy).toEqual([
      { field: 'position', direction: 'asc' },
      { field: 'created_at', direction: 'asc' },
      { field: 'id', direction: 'asc' },
    ])
  })
})

describe('getPageById / getPageBySlug', () => {
  it('getPageById passes through findById', async () => {
    mockFindById.mockResolvedValue(makePage())
    const out = await getPageById('p-1')
    expect(out?.id).toBe('p-1')
  })

  it('getPageBySlug scopes by space_id + slug', async () => {
    mockFindOne.mockResolvedValue(makePage({ slug: 'guide' }))
    await getPageBySlug('sp-1', 'guide')
    expect(mockFindOne.mock.calls[0][1]).toEqual([
      { field: 'space_id', operator: '=', value: 'sp-1' },
      { field: 'slug', operator: '=', value: 'guide' },
    ])
  })
})

describe('getBreadcrumbs', () => {
  it('returns root-first trail by walking parent_id', async () => {
    // Tree: root → mid → leaf
    const root = makePage({ id: 'root', slug: 'root', title: 'Root', parent_id: null })
    const mid = makePage({ id: 'mid', slug: 'mid', title: 'Mid', parent_id: 'root' })
    const leaf = makePage({ id: 'leaf', slug: 'leaf', title: 'Leaf', parent_id: 'mid' })
    mockFindById.mockImplementation((_table: string, id: string) =>
      Promise.resolve({ leaf, mid, root }[id] ?? null),
    )
    const trail = await getBreadcrumbs('leaf')
    expect(trail.map((b) => b.id)).toEqual(['root', 'mid', 'leaf'])
    expect(trail[0].title).toBe('Root')
    expect(trail[2].title).toBe('Leaf')
  })

  it('returns just the page itself when it has no parent', async () => {
    mockFindById.mockResolvedValue(makePage())
    expect(await getBreadcrumbs('p-1')).toEqual([{ id: 'p-1', slug: 'home', title: 'Home' }])
  })

  it('returns empty trail for missing page', async () => {
    mockFindById.mockResolvedValue(null)
    expect(await getBreadcrumbs('missing')).toEqual([])
  })

  it('stops at a repeated page in a legacy cycle', async () => {
    // Cycle: a → b → a → b ...
    const a = makePage({ id: 'a', parent_id: 'b' })
    const b = makePage({ id: 'b', parent_id: 'a' })
    mockFindById.mockImplementation((_table: string, id: string) =>
      Promise.resolve({ a, b }[id] ?? null),
    )
    const trail = await getBreadcrumbs('a')
    expect(trail.map((page) => page.id)).toEqual(['b', 'a'])
  })

  it('keeps the depth limit for a valid parent chain', async () => {
    const leaf = makePage({ id: 'leaf', parent_id: 'root' })
    mockFindById.mockResolvedValueOnce(leaf)
    const trail = await getBreadcrumbs('leaf', 1)
    expect(trail.map((page) => page.id)).toEqual(['leaf'])
    expect(mockFindById).toHaveBeenCalledTimes(1)
  })

  it('stops at a legacy foreign-space parent without exposing its title', async () => {
    mockFindById
      .mockResolvedValueOnce(makePage({ id: 'leaf', parent_id: 'private' }))
      .mockResolvedValueOnce(makePage({ id: 'private', space_id: 'another-space' }))
    const trail = await getBreadcrumbs('leaf')
    expect(trail.map((page) => page.id)).toEqual(['leaf'])
  })
})

describe('createPage', () => {
  it('rejects a duplicate slug in the same space', async () => {
    mockFindOne.mockResolvedValue(makePage())
    await expect(
      createPage({ space_id: 'sp-1', slug: 'home', title: 'Home' }),
    ).rejects.toBeInstanceOf(WikiSlugConflictError)
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('defaults body="", position=0, is_published=false, parent_id=null', async () => {
    mockCreate.mockResolvedValue({ data: makePage() })
    await createPage({ space_id: 'sp-1', slug: 'x', title: 'X' })
    const payload = mockCreate.mock.calls[0][1]
    expect(payload.body).toBe('')
    expect(payload.position).toBe(0)
    expect(payload.is_published).toBe(false)
    expect(payload.parent_id).toBeNull()
  })

  it('preserves provided body / position / is_published / parent_id', async () => {
    mockCreate.mockResolvedValue({ data: makePage() })
    mockFindById.mockResolvedValueOnce(makePage({ id: 'parent' }))
    await createPage({
      space_id: 'sp-1',
      slug: 'x',
      title: 'X',
      body: '# yo',
      position: 5,
      is_published: true,
      parent_id: 'parent',
    })
    const payload = mockCreate.mock.calls[0][1]
    expect(payload.body).toBe('# yo')
    expect(payload.position).toBe(5)
    expect(payload.is_published).toBe(true)
    expect(payload.parent_id).toBe('parent')
  })

  it.each([null, makePage({ id: 'parent', space_id: 'another-space' })])(
    'rejects a missing or cross-space parent before creating a page',
    async (parent) => {
      mockFindById.mockResolvedValueOnce(parent)
      await expect(
        createPage({ space_id: 'sp-1', slug: 'x', title: 'X', parent_id: 'parent' }),
      ).rejects.toBeInstanceOf(InvalidWikiParentError)
      expect(mockCreate).not.toHaveBeenCalled()
    },
  )

  it('skips search indexing when search provider is absent', async () => {
    mockHasSearch.mockReturnValue(false)
    mockCreate.mockResolvedValue({ data: makePage() })
    await createPage({ space_id: 'sp-1', slug: 'x', title: 'X' })
    expect(mockIndex).not.toHaveBeenCalled()
  })

  it('indexes via search bond when provider is present', async () => {
    mockHasSearch.mockReturnValue(true)
    mockCreate.mockResolvedValue({ data: makePage({ id: 'p-new', title: 'New' }) })
    mockIndex.mockResolvedValue(undefined)
    await createPage({ space_id: 'sp-1', slug: 'x', title: 'New' })
    expect(mockIndex).toHaveBeenCalledWith(
      'wiki_pages',
      'p-new',
      expect.objectContaining({ title: 'New' }),
    )
    expect(mockCreateIndex).toHaveBeenCalledWith(
      'wiki_pages',
      expect.objectContaining({ filterableFields: ['space_id', 'is_published'] }),
    )
  })

  it('swallows search indexing errors (best-effort)', async () => {
    mockHasSearch.mockReturnValue(true)
    mockIndex.mockRejectedValue(new Error('search down'))
    mockCreate.mockResolvedValue({ data: makePage() })
    // Must not throw
    await expect(createPage({ space_id: 'sp-1', slug: 'x', title: 'X' })).resolves.toBeDefined()
  })
})

describe('updatePage', () => {
  it('rejects reparenting to a descendant before updating', async () => {
    mockFindById
      .mockResolvedValueOnce(makePage({ id: 'p-1' }))
      .mockResolvedValueOnce(makePage({ id: 'p-1' }))
      .mockResolvedValueOnce(makePage({ id: 'descendant', parent_id: 'p-1' }))
    await expect(updatePage('p-1', { parent_id: 'descendant' })).rejects.toBeInstanceOf(
      InvalidWikiParentError,
    )
    expect(mockUpdateById).not.toHaveBeenCalled()
  })

  it('allows moving a page to a valid parent in the same space', async () => {
    const updated = makePage({ id: 'p-1', parent_id: 'parent' })
    mockFindById
      .mockResolvedValueOnce(makePage())
      .mockResolvedValueOnce(makePage())
      .mockResolvedValueOnce(makePage({ id: 'parent' }))
      .mockResolvedValueOnce(updated)
    expect(await updatePage('p-1', { parent_id: 'parent' })).toEqual(updated)
    expect(mockUpdateById).toHaveBeenCalledWith('wiki_pages', 'p-1', {
      parent_id: 'parent',
      updated_at: expect.any(String),
    })
  })

  it('serializes competing reparent operations within a space', async () => {
    const pages = new Map([
      ['page-a', makePage({ id: 'page-a' })],
      ['page-b', makePage({ id: 'page-b' })],
    ])
    mockFindById.mockImplementation(async (_table: string, id: string) => pages.get(id) ?? null)
    mockUpdateById.mockImplementation(
      async (_table: string, id: string, patch: Partial<WikiPageRow>) => {
        pages.set(id, makePage({ ...pages.get(id), ...patch }))
      },
    )

    const outcomes = await Promise.allSettled([
      updatePage('page-a', { parent_id: 'page-b' }),
      updatePage('page-b', { parent_id: 'page-a' }),
    ])
    expect(outcomes).toEqual([
      { status: 'fulfilled', value: expect.objectContaining({ parent_id: 'page-b' }) },
      { status: 'rejected', reason: expect.any(InvalidWikiParentError) },
    ])
    expect(pages.get('page-b')?.parent_id).toBeNull()
  })

  it('returns the refreshed row and reindexes when search is on', async () => {
    mockHasSearch.mockReturnValue(true)
    mockFindById.mockResolvedValue(makePage({ title: 'Updated' }))
    mockUpdateById.mockResolvedValue({ data: {} })
    mockIndex.mockResolvedValue(undefined)
    const out = await updatePage('p-1', { title: 'Updated' })
    expect(out?.title).toBe('Updated')
    expect(mockIndex).toHaveBeenCalled()
  })

  it('skips reindex when row is missing post-update', async () => {
    mockHasSearch.mockReturnValue(true)
    mockFindById.mockResolvedValue(null)
    mockUpdateById.mockResolvedValue({ data: {} })
    const out = await updatePage('p-1', { title: 'X' })
    expect(out).toBeNull()
    expect(mockIndex).not.toHaveBeenCalled()
  })
})

describe('deletePage', () => {
  it('recursively deletes children before parent', async () => {
    mockHasSearch.mockReturnValue(true)
    // p-1 has children c1, c2; c1 has grandchild gc1; c2 has none.
    mockFindById.mockResolvedValueOnce(makePage()).mockResolvedValueOnce(makePage())
    mockFindMany.mockImplementation((_table: string, q: { where: Array<{ value: string }> }) => {
      const parent = q.where[0].value
      if (parent === 'p-1') return Promise.resolve([makePage({ id: 'c1' }), makePage({ id: 'c2' })])
      if (parent === 'c1') return Promise.resolve([makePage({ id: 'gc1' })])
      return Promise.resolve([])
    })
    mockDeleteById.mockResolvedValue({ affected: 1 })
    await deletePage('p-1')
    const deletedOrder = mockDeleteById.mock.calls.map((c) => c[1])
    // grandchild first, then children, then parent
    expect(deletedOrder.indexOf('gc1')).toBeLessThan(deletedOrder.indexOf('c1'))
    expect(deletedOrder.indexOf('c1')).toBeLessThan(deletedOrder.indexOf('p-1'))
    expect(deletedOrder.indexOf('c2')).toBeLessThan(deletedOrder.indexOf('p-1'))
    expect(mockDeleteDocument.mock.calls).toEqual(
      ['p-1', 'c1', 'gc1', 'c2'].map((id) => ['wiki_pages', id]),
    )
  })

  it('detaches legacy foreign-space children before deletion can cascade', async () => {
    mockFindById.mockResolvedValueOnce(makePage()).mockResolvedValueOnce(makePage())
    mockFindMany.mockResolvedValueOnce([makePage({ id: 'other', space_id: 'sp-2' })])
    await deletePage('p-1')
    expect(mockUpdateMany).toHaveBeenCalledWith(
      'wiki_pages',
      [
        { field: 'parent_id', operator: '=', value: 'p-1' },
        { field: 'space_id', operator: '!=', value: 'sp-1' },
      ],
      { parent_id: null },
    )
    expect(mockUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(
      mockDeleteById.mock.invocationCallOrder[0],
    )
    expect(mockDeleteById.mock.calls).toEqual([['wiki_pages', 'p-1']])
  })

  it('visits each page once in a legacy cycle', async () => {
    const page = makePage({ id: 'root', parent_id: 'child' })
    const child = makePage({ id: 'child', parent_id: 'root' })
    mockFindById.mockResolvedValueOnce(page).mockResolvedValueOnce(page)
    mockFindMany.mockResolvedValueOnce([child]).mockResolvedValueOnce([page])
    await deletePage('root')
    expect(mockDeleteById.mock.calls).toEqual([
      ['wiki_pages', 'child'],
      ['wiki_pages', 'root'],
    ])
  })

  it('returns true after deletion (no-op safe)', async () => {
    mockFindMany.mockResolvedValue([])
    mockDeleteById.mockResolvedValue({ affected: 1 })
    expect(await deletePage('p-1')).toBe(true)
  })
})

describe('countPagesInSpace', () => {
  it('counts scoped to space_id', async () => {
    mockCount.mockResolvedValue(13)
    expect(await countPagesInSpace('sp-1')).toBe(13)
    expect(mockCount.mock.calls[0][1]).toEqual([
      { field: 'space_id', operator: '=', value: 'sp-1' },
    ])
  })
})
