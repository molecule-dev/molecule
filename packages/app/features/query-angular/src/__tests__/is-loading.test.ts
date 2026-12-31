// @vitest-environment jsdom
/**
 * Port of `query-react/src/__tests__/is-loading.test.tsx`: verifies `isLoading`
 * across idle, disabled, initial load, success, error, background refetch,
 * `keepPreviousData`, principal switching, and custom providers omitting `isLoading`.
 */
import '@angular/compiler'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { QueryClient, QueryProvider, QueryState } from '@molecule/app-query'
import { getQueryClient, resetQueryClient, setProvider } from '@molecule/app-query'
import { provider as memoryProvider } from '@molecule/app-query-memory'
import { provider as tanstackProvider } from '@molecule/app-query-tanstack'

import { drain } from './harness.js'
import { destroyQueryMounts, mountQuery } from './query-harness.js'

afterEach(async () => {
  await destroyQueryMounts()
  resetQueryClient()
})

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: Error) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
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
    const nullHook = await mountQuery<string>(() => null)
    expect(nullHook.value().status).toBe('idle')
    expect(nullHook.value().isLoading).toBe(false)
    expect(nullHook.value().isFetching).toBe(false)
    await nullHook.destroy()

    let enabled = false
    const pending = deferred<string>()
    const fetch = vi.fn(() => pending.promise)
    const h = await mountQuery<string>(() => ({ key: ['disabled-check'], enabled, fetch }))
    await drain()
    expect(h.value().status).toBe('idle')
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(false)
    expect(fetch).not.toHaveBeenCalled()

    enabled = true
    await h.rerender()
    await drain()
    expect(h.value().status).toBe('loading')
    expect(h.value().isLoading).toBe(true)
    expect(h.value().isFetching).toBe(true)

    pending.resolve('ready')
    await drain()
    expect(h.value().status).toBe('success')
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(false)
  })

  it('sets isLoading and isFetching true on initial fetch, then false on success', async () => {
    const gate = deferred<string>()
    const h = await mountQuery<string>(() => ({ key: ['initial-load'], fetch: () => gate.promise }))
    await drain()
    expect(h.value().status).toBe('loading')
    expect(h.value().isLoading).toBe(true)
    expect(h.value().isFetching).toBe(true)

    gate.resolve('loaded')
    await drain()
    expect(h.value().data).toBe('loaded')
    expect(h.value().status).toBe('success')
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(false)
  })

  it('clears isLoading and isFetching when the initial fetch fails', async () => {
    const gate = deferred<string>()
    const h = await mountQuery<string>(() => ({
      key: ['initial-error'],
      fetch: () => gate.promise,
    }))
    await drain()
    expect(h.value().isLoading).toBe(true)
    expect(h.value().isFetching).toBe(true)

    gate.reject(new Error('network down'))
    await drain()
    expect(h.value().status).toBe('error')
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(false)
  })

  it('keeps isLoading false while isFetching is true during a background refetch', async () => {
    getQueryClient().set(['refetch-target'], 'cached')
    const gate = deferred<string>()
    const fetch = vi.fn(() => gate.promise)
    const h = await mountQuery<string>(() => ({ key: ['refetch-target'], fetch }))
    expect(h.value().data).toBe('cached')
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(false)

    const refresh = h.value().refetch()
    await drain()
    expect(h.value().data).toBe('cached')
    expect(h.value().status).toBe('success')
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(true)

    gate.resolve('updated')
    await refresh
    await drain()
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
    const h = await mountQuery<string[]>(() => ({
      key: ['items', principal, page],
      principal,
      keepPreviousData: true,
      fetch,
    }))
    await drain()
    expect(h.value().data).toEqual(['a1'])
    expect(h.value().isLoading).toBe(false)

    page = 2
    await h.rerender()
    await drain()
    expect(h.value().data).toEqual(['a1'])
    expect(h.value().isPreviousData).toBe(true)
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(true)

    page2.resolve(['a2'])
    await drain()
    expect(h.value().data).toEqual(['a2'])
    expect(h.value().isPreviousData).toBeUndefined()
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(false)

    principal = 'bob'
    page = 1
    await h.rerender()
    await drain()
    expect(h.value().data).toBeUndefined()
    expect(h.value().isPreviousData).toBeUndefined()
    expect(h.value().isLoading).toBe(true)
    expect(h.value().isFetching).toBe(true)

    bobPage1.resolve(['b1'])
    await drain()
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
    const h = await mountQuery<string>(() => ({
      key: ['legacy', page],
      principal: 'u1',
      keepPreviousData: true,
      fetch: () => (page === 1 ? initial.promise : next.promise),
    }))
    await drain()
    expect(h.value().status).toBe('loading')
    expect(h.value().isLoading).toBe(true)

    initial.resolve('one')
    await drain()
    expect(h.value().status).toBe('success')
    expect(h.value().isLoading).toBe(false)

    page = 2
    await h.rerender()
    await drain()
    expect(h.value().isPreviousData).toBe(true)
    expect(h.value().isLoading).toBe(false)
    expect(h.value().isFetching).toBe(true)

    next.resolve('two')
    await drain()
    expect(h.value().data).toBe('two')
    expect(h.value().isLoading).toBe(false)
  })
})
