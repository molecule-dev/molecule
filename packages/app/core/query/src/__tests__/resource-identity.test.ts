import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryResource, hashQueryKey, type QueryKey, type QueryOptions } from '../index.js'
import { resetQueryClient, setProvider } from '../provider.js'
import { fakeQueryClient } from './fake-client.js'

const cache = fakeQueryClient()

const pinnedNote = { id: 'folder/note 1', pinned: true }
const post = vi.fn(async () => ({ data: pinnedNote }))
const remove = vi.fn(async () => ({ data: { ...pinnedNote, pinned: false } }))
const put = vi.fn(async () => ({ data: pinnedNote }))
const http = vi.fn(() => ({ get: vi.fn(), post, put, patch: vi.fn(), delete: remove }))
const notes = createQueryResource<typeof pinnedNote>({ name: 'notes', path: '/notes', http })

beforeEach(() => {
  resetQueryClient()
  setProvider({ name: 'fake', createClient: () => cache })
  vi.clearAllMocks()
})

describe('query resource record identity', () => {
  it('rejects both directions of a toggle before sending a request with an empty ID', async () => {
    const results = await Promise.allSettled([
      notes.toggle('reader', '', 'pin', true),
      notes.toggle('reader', '', 'pin', false),
    ])
    expect(post).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    expect(http).not.toHaveBeenCalled()
    expect(results).toEqual([
      { status: 'rejected', reason: new Error('notes: a record ID is required') },
      { status: 'rejected', reason: new Error('notes: a record ID is required') },
    ])
    expect(cache.invalidate).not.toHaveBeenCalled()
  })

  it('rejects update and removal before acquiring the transport for a missing ID', async () => {
    const results = await Promise.allSettled([
      notes.update('reader', '', { pinned: true }),
      notes.remove('reader', ''),
    ])
    expect(http).not.toHaveBeenCalled()
    expect(results).toEqual([
      { status: 'rejected', reason: new Error('notes: a record ID is required') },
      { status: 'rejected', reason: new Error('notes: a record ID is required') },
    ])
    expect(cache.set).not.toHaveBeenCalled()
  })

  it('encodes a loaded ID as one segment and publishes both saved toggle responses', async () => {
    await expect(notes.toggle('reader', pinnedNote.id, 'pin', true)).resolves.toEqual(pinnedNote)
    await expect(notes.toggle('reader', pinnedNote.id, 'pin', false)).resolves.toEqual({
      ...pinnedNote,
      pinned: false,
    })
    expect(post).toHaveBeenCalledExactlyOnceWith('/notes/folder%2Fnote%201/pin')
    expect(remove).toHaveBeenCalledExactlyOnceWith('/notes/folder%2Fnote%201/pin')
    expect(cache.set.mock.calls).toEqual([
      [['notes', 'reader', 'detail', pinnedNote.id], pinnedNote],
      [['notes', 'reader', 'detail', pinnedNote.id], { ...pinnedNote, pinned: false }],
    ])
  })

  it('still treats an empty collection ID as no detail read and creates at the collection path', async () => {
    expect(notes.detail('reader', '')).toBeNull()
    expect(http).not.toHaveBeenCalled()
    await expect(notes.create('reader', { pinned: true })).resolves.toEqual(pinnedNote)
    expect(post).toHaveBeenCalledExactlyOnceWith('/notes', { pinned: true })
  })

  it('documents paired typed list() vs listPage() calls, principal isolation, independent errors, and raw-envelope separation', () => {
    const indexSrc = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
    const resourceSrc = readFileSync(new URL('../resource.ts', import.meta.url), 'utf8')

    // First-read index remarks pair list() -> T[] with listPage() -> Page and distinguish the raw HTTP envelope.
    expect(indexSrc).toMatch(/QueryOptions<[\w]+(\[\])?>\s*=\s*\w+\.list\(viewer,\s*params\)/)
    expect(indexSrc).toMatch(/listPage\(viewer,\s*params,\s*readPage/)
    expect(indexSrc).toMatch(/raw HTTP envelope/i)
    expect(indexSrc).toMatch(/independent/i)
    expect(indexSrc).toMatch(/principal/i)

    // QueryResource JSDoc pairs list(viewer, params) and listPage(viewer, params, readPage, ...) directly.
    const ifacePos = resourceSrc.indexOf('export interface QueryResource<')
    expect(ifacePos).toBeGreaterThan(0)
    const resourceInterfaceDoc = resourceSrc.slice(Math.max(0, ifacePos - 1_800), ifacePos)
    expect(resourceInterfaceDoc).not.toContain('\u2014')
    expect(resourceInterfaceDoc).toMatch(/list\(viewer,\s*params\)/)
    expect(resourceInterfaceDoc).toMatch(/listPage\(viewer,\s*params,\s*readPage/)
    expect(resourceInterfaceDoc).toMatch(/raw HTTP envelope/i)
    expect(resourceInterfaceDoc).toMatch(/independent/i)
  })

  it(
    'compiles paired list() (T[]) and listPage() (Page) projections and rejects .data on T[]',
    { timeout: 20_000 },
    () => {
      const check = (source: string): Array<{ code: number; message: string }> => {
        const file = fileURLToPath(new URL('../../resource-projection-check.ts', import.meta.url))
        const config: ts.CompilerOptions = {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.NodeNext,
          moduleResolution: ts.ModuleResolutionKind.NodeNext,
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
        }
        const host = ts.createCompilerHost(config)
        const read = host.getSourceFile.bind(host)
        host.getSourceFile = (name, ...rest) =>
          path.resolve(name) === file
            ? ts.createSourceFile(name, source, config.target!, true)
            : read(name, ...rest)
        return ts.getPreEmitDiagnostics(ts.createProgram([file], config, host)).map((d) => ({
          code: d.code,
          message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
        }))
      }

      const valid = check(`
        import { createQueryResource, type QueryOptions, type ResourceHttp } from './src/index.js'
        interface Entry { id: string; label: string }
        interface EntryPage { data: Entry[]; total: number; limit: number; offset: number }
        declare const getHttp: () => ResourceHttp
        const entries = createQueryResource<Entry>({
          name: 'entries',
          path: '/entries',
          http: getHttp,
          readList: (res) => (res.data as EntryPage).data,
        })
        const params = { tag: 'ops', limit: 20, offset: 0 }
        const rows: QueryOptions<Entry[]> = entries.list('viewer-1', params)
        const page: QueryOptions<EntryPage> = entries.listPage(
          'viewer-1',
          params,
          (res) => res.data as EntryPage,
          '/entries',
          (current, id) => ({ ...current, data: current.data.filter((item) => item.id !== id), total: Math.max(0, current.total - 1) }),
        )
        void rows; void page
      `)
      expect(valid).toEqual([])

      // Reading .data on list()'s T[] result must fail TypeScript compilation.
      const wrongEnvelope = check(`
        import { createQueryResource, type ResourceHttp } from './src/index.js'
        interface Entry { id: string; label: string }
        declare const getHttp: () => ResourceHttp
        const entries = createQueryResource<Entry>({ name: 'entries', path: '/entries', http: getHttp })
        export async function broken(signal: AbortSignal) {
          const rows = await entries.list('viewer-1', { limit: 10 }).fetch(signal)
          return rows.data
        }
      `)
      expect(wrongEnvelope.some((d) => d.code === 2339)).toBe(true)
    },
  )

  it('forwards params once, isolates principals, deduplicates list() rows, keeps independent errors, and removes deleted IDs from both list() and listPage()', async () => {
    interface Item {
      id: string
      label: string
    }
    interface ItemPage {
      data: Item[]
      total: number
      limit: number
      offset: number
    }

    const store = new Map<string, unknown>()
    const statefulClient = {
      get: <T>(key: QueryKey) => store.get(hashQueryKey(key)) as T | undefined,
      getState: <T>(key: QueryKey) => ({
        data: store.get(hashQueryKey(key)) as T | undefined,
        status: store.has(hashQueryKey(key)) ? ('success' as const) : ('idle' as const),
        error: undefined,
        isFetching: false,
        updatedAt: undefined,
      }),
      fetch: vi.fn(async <T>(options: QueryOptions<T>): Promise<T> => {
        const value = await options.fetch(new AbortController().signal)
        const normalized = options.normalizeData ? options.normalizeData(value) : value
        store.set(hashQueryKey(options.key), normalized)
        return normalized
      }),
      prefetch: () => undefined,
      set: vi.fn((key: QueryKey, data: unknown) => {
        store.set(hashQueryKey(key), data)
      }),
      invalidate: vi.fn(),
      subscribe: () => () => undefined,
      clear: vi.fn(() => store.clear()),
    }
    resetQueryClient()
    setProvider({ name: 'stateful-fake', createClient: () => statefulClient })

    let deletedFromServer = false
    const get = vi.fn(async (reqPath: string, opts?: { params?: Record<string, unknown> }) => {
      if (opts?.params?.tag === 'broken') {
        throw new Error('tag filter failed')
      }
      const rows: Item[] = deletedFromServer
        ? [{ id: 'item-2', label: 'Shared label' }]
        : [
            { id: 'item-1', label: 'Shared label' },
            { id: 'item-1', label: 'Duplicate id ignored' },
            { id: 'item-2', label: 'Shared label' },
          ]
      if (reqPath === '/items/archived') {
        return { data: { data: rows, total: deletedFromServer ? 1 : 2, limit: 2, offset: 0 } }
      }
      return { data: { data: rows, total: deletedFromServer ? 1 : 4, limit: 2, offset: 0 } }
    })
    const del = vi.fn(async () => {
      deletedFromServer = true
      return { data: undefined }
    })

    const items = createQueryResource<Item>({
      name: 'items',
      path: '/items',
      http: () => ({ get, post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: del }),
      readList: (res) => (res.data as ItemPage).data,
    })

    const params = { tag: 'ops', limit: 2, offset: 0 }
    const rowsA = items.list('viewer-a', params)
    const rowsB = items.list('viewer-b', params)
    const pageA = items.listPage<ItemPage>(
      'viewer-a',
      params,
      (res) => res.data as ItemPage,
      '/items',
      (page, id) => {
        const nextData = page.data.filter((row) => row.id !== id)
        return nextData.length === page.data.length
          ? page
          : {
              ...page,
              data: nextData,
              total: Math.max(0, page.total - (page.data.length - nextData.length)),
            }
      },
    )
    const failingA = items.list('viewer-a', { tag: 'broken', limit: 2, offset: 0 })

    // Principal and cache keys isolate viewers and keep list vs listPage separate.
    expect(rowsA.principal).toBe('viewer-a')
    expect(rowsB.principal).toBe('viewer-b')
    expect(pageA.principal).toBe('viewer-a')
    expect(hashQueryKey(rowsA.key)).not.toBe(hashQueryKey(rowsB.key))
    expect(hashQueryKey(rowsA.key)).not.toBe(hashQueryKey(pageA.key))

    // list() returns T[] deduplicated by id while keeping equal labels on distinct ids.
    const fetchedRows = await statefulClient.fetch(rowsA)
    expect(fetchedRows).toEqual([
      { id: 'item-1', label: 'Shared label' },
      { id: 'item-2', label: 'Shared label' },
    ])
    expect(get).toHaveBeenLastCalledWith('/items', expect.objectContaining({ params }))

    // listPage() returns the selected page envelope exposing total for next-page reachability.
    const fetchedPage = await statefulClient.fetch(pageA)
    expect(fetchedPage.total).toBe(4)
    expect(fetchedPage.offset + fetchedPage.limit < fetchedPage.total).toBe(true)

    // Independent query failure rejects without corrupting the already-cached sibling query.
    await expect(statefulClient.fetch(failingA)).rejects.toThrow('tag filter failed')
    expect(statefulClient.get<Item[]>(rowsA.key)).toEqual(fetchedRows)

    // Removing an item updates both list() and listPage() caches for viewer-a only.
    await items.remove('viewer-a', 'item-1')
    expect(statefulClient.get<Item[]>(rowsA.key)).toEqual([{ id: 'item-2', label: 'Shared label' }])
    expect(statefulClient.get<ItemPage>(pageA.key)).toMatchObject({
      data: [{ id: 'item-2', label: 'Shared label' }],
      total: 1,
    })
  })
})
