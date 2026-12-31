// @vitest-environment jsdom
/**
 * Port of `query-react/src/__tests__/is-loading.test.tsx`: verifies `isLoading`
 * across idle, disabled, initial load, success, error, background refetch,
 * `keepPreviousData`, principal switching, and custom providers omitting `isLoading`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { QueryClient, QueryOptions, QueryProvider, QueryState } from '@molecule/app-query'
import { getQueryClient, resetQueryClient, setProvider } from '@molecule/app-query'
import { provider as memoryProvider } from '@molecule/app-query-memory'
import { provider as tanstackProvider } from '@molecule/app-query-tanstack'

import { deferred, renderHook, settle } from './helpers/harness.js'

const mounted: Array<{ unmount: () => Promise<void> }> = []
afterEach(async () => {
  for (const item of mounted.splice(0)) await item.unmount()
  resetQueryClient()
})

function hook<T>(initial: QueryOptions<T> | null) {
  const m = renderHook<T>(initial)
  mounted.push(m)
  return m
}

function createLegacyProviderWithoutIsLoading(): QueryProvider {
  return {
    name: 'legacy-no-is-loading',
    createClient(): QueryClient {
      const inner = memoryProvider.createClient()
      const strip = <T>(state: QueryState<T>): QueryState<T> => ({
        data: state.data,
        status: state.status,
        error: state.error,
        isFetching: state.isFetching,
        updatedAt: state.updatedAt,
      })
      return {
        get: (key) => inner.get(key),
        getState: (key) => strip(inner.getState(key)),
        fetch: (options) => inner.fetch(options),
        prefetch: (options) => inner.prefetch(options),
        set: (key, data) => inner.set(key, data),
        invalidate: (key) => inner.invalidate(key),
        subscribe: (options, listener) => inner.subscribe(options, (s) => listener(strip(s))),
        clear: () => inner.clear(),
      }
    },
  }
}

describe.each([
  ['memory', memoryProvider],
  ['tanstack', tanstackProvider],
] as const)('useQuery isLoading over the %s bond', (_name, bond: QueryProvider) => {
  beforeEach(() => {
    resetQueryClient()
    setProvider(bond)
  })

  it('reports isLoading false when idle or disabled via null or enabled false', async () => {
    const nullHook = hook<string>(null)
    expect(nullHook.value().status).toBe('idle')
    expect(nullHook.value().isLoading).toBe(false)
    expect(nullHook.value().isFetching).toBe(false)
    await nullHook.unmount()

    const pending = deferred<string>()
    const fetch = vi.fn(() => pending.promise)
    const h = hook<string>({ key: ['disabled-check'], enabled: false, fetch })
    await settle()
    expect(h.value().status).toBe('idle')
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(false)
    expect(fetch).not.toHaveBeenCalled()

    h.setOptions({ key: ['disabled-check'], enabled: true, fetch })
    await settle()
    expect(h.value().status).toBe('loading')
    expect(h.value().isLoading).toBe(true)
    expect(h.value().isFetching).toBe(true)

    pending.resolve('ready')
    await settle()
    expect(h.value().status).toBe('success')
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(false)
  })

  it('sets isLoading and isFetching true on initial fetch, then false on success', async () => {
    const gate = deferred<string>()
    const h = hook<string>({ key: ['initial-load'], fetch: () => gate.promise })
    await settle()
    expect(h.value().status).toBe('loading')
    expect(h.value().isLoading).toBe(true)
    expect(h.value().isFetching).toBe(true)

    gate.resolve('loaded')
    await settle()
    expect(h.value().data).toBe('loaded')
    expect(h.value().status).toBe('success')
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(false)
  })

  it('clears isLoading and isFetching when the initial fetch fails', async () => {
    const gate = deferred<string>()
    const h = hook<string>({ key: ['initial-error'], fetch: () => gate.promise })
    await settle()
    expect(h.value().isLoading).toBe(true)
    expect(h.value().isFetching).toBe(true)

    gate.reject(new Error('network down'))
    await settle()
    expect(h.value().status).toBe('error')
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(false)
  })

  it('keeps isLoading false while isFetching is true during a background refetch', async () => {
    getQueryClient().set(['refetch-target'], 'cached')
    const gate = deferred<string>()
    const fetch = vi.fn(() => gate.promise)
    const h = hook<string>({ key: ['refetch-target'], fetch })
    expect(h.value().data).toBe('cached')
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(false)

    const refresh = h.value().refetch()
    await settle()
    expect(h.value().data).toBe('cached')
    expect(h.value().status).toBe('success')
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(true)

    gate.resolve('updated')
    await refresh
    await settle()
    expect(h.value().data).toBe('updated')
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(false)
  })

  it('keeps isLoading false during keepPreviousData and sets it true on principal switch', async () => {
    let principal = 'alice'
    let page = 1
    const page2 = deferred<string[]>()
    const bobPage1 = deferred<string[]>()
    const fetch = vi.fn(() => {
      if (principal === 'alice' && page === 1) return Promise.resolve(['a1'])
      if (principal === 'alice' && page === 2) return page2.promise
      return bobPage1.promise
    })
    const options = () => ({
      key: ['items', principal, page],
      principal,
      keepPreviousData: true,
      fetch,
    })
    const h = hook<string[]>(options())
    await settle()
    expect(h.value().data).toEqual(['a1'])
    expect(h.value().isLoading).toBe(false)

    page = 2
    h.setOptions(options())
    await settle()
    expect(h.value().data).toEqual(['a1'])
    expect(h.value().isPreviousData).toBe(true)
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(true)

    page2.resolve(['a2'])
    await settle()
    expect(h.value().data).toEqual(['a2'])
    expect(h.value().isPreviousData).toBeUndefined()
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(false)

    principal = 'bob'
    page = 1
    h.setOptions(options())
    await settle()
    expect(h.value().data).toBeUndefined()
    expect(h.value().isPreviousData).toBeUndefined()
    expect(h.value().isLoading).toBe(true)
    expect(h.value().isFetching).toBe(true)

    bobPage1.resolve(['b1'])
    await settle()
    expect(h.value().data).toEqual(['b1'])
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(false)
  })
})

describe('useQuery isLoading with custom providers', () => {
  beforeEach(() => {
    resetQueryClient()
    setProvider(createLegacyProviderWithoutIsLoading())
  })

  it('derives boolean isLoading from status when a custom provider omits isLoading', async () => {
    const initial = deferred<string>()
    const next = deferred<string>()
    let page = 1
    const options = () => ({
      key: ['legacy', page],
      principal: 'u1',
      keepPreviousData: true,
      fetch: () => (page === 1 ? initial.promise : next.promise),
    })
    const h = hook<string>(options())
    await settle()
    expect(h.value().status).toBe('loading')
    expect(h.value().isLoading).toBe(true)

    initial.resolve('one')
    await settle()
    expect(h.value().status).toBe('success')
    expect(h.value().isLoading).toBe(false)

    page = 2
    h.setOptions(options())
    await settle()
    expect(h.value().isPreviousData).toBe(true)
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(true)

    next.resolve('two')
    await settle()
    expect(h.value().data).toBe('two')
    expect(h.value().isLoading).toBe(false)
  })
})
