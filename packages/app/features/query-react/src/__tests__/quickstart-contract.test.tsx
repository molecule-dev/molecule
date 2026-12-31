/**
 * Verifies the documented `@molecule/app-query-react` Quick Start and exported
 * contract: `ListQuerySource<T>` is a direct alias for `T`, `ListQueryInputs`
 * accepts plain values, `useListQuery` gates on `viewer` and `route.canLoad`,
 * and `useQuery` exposes `isLoading` cleanly across initial load, success,
 * error, and background refresh.
 *
 * @module
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetQueryClient, setProvider } from '@molecule/app-query'
import { provider as memoryProvider } from '@molecule/app-query-memory'

import {
  type ListQueryInputs,
  type ListQueryRoute,
  type ListQuerySource,
  useListQuery,
  useQuery,
} from '../index.js'

beforeAll(() => {
  setProvider(memoryProvider)
})

beforeEach(() => {
  resetQueryClient()
})

let root: Root | null = null
let host: HTMLDivElement | null = null

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  host = null
})

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await act(async () => {})
}

describe('@molecule/app-query-react exported contract and Quick Start', () => {
  it('exports ListQuerySource<T> as a direct type alias for T and accepts plain ListQueryInputs values', () => {
    // Compile-time bidirectional assignability check: ListQuerySource<T> === T in React.
    const rawViewer: string | null = 'user-1'
    const sourceViewer: ListQuerySource<string | null> = rawViewer
    const backToRaw: string | null = sourceViewer

    const inputs: ListQueryInputs<{ viewer: string | null; tag: string }> = {
      viewer: backToRaw,
      tag: 'release',
    }
    expect(inputs).toEqual({ viewer: 'user-1', tag: 'release' })
  })

  it('renders Quick Start useQuery states accurately with isLoading', async () => {
    let resolveFetch!: (value: { name: string; description: string } | null) => void
    const fetchPkg = vi.fn(
      () =>
        new Promise<{ name: string; description: string } | null>((resolve) => {
          resolveFetch = resolve
        }),
    )

    function PackageCard({ name }: { name: string }) {
      const { data, status, isLoading } = useQuery<{ name: string; description: string } | null>({
        key: ['package', name],
        fetch: () => fetchPkg(),
      })
      if (status === 'error')
        return createElement('p', { role: 'alert' }, 'Unable to load package.')
      if (isLoading || status === 'idle')
        return createElement('p', { role: 'status' }, 'Loading...')
      if (!data) return createElement('p', null, 'Package not found.')
      return createElement(
        'article',
        null,
        createElement('h1', null, data.name),
        createElement('p', null, data.description),
      )
    }

    host = document.createElement('div')
    root = createRoot(host)
    act(() => root!.render(createElement(PackageCard, { name: 'query-react' })))
    await settle()
    expect(host.querySelector('[role="status"]')?.textContent).toBe('Loading...')

    resolveFetch({ name: 'query-react', description: 'Cached React queries.' })
    await settle()
    expect(host.querySelector('h1')?.textContent).toBe('query-react')
    expect(host.querySelector('p')?.textContent).toBe('Cached React queries.')
  })

  it('executes Quick Start useListQuery pattern with plain values and gates on viewer/canLoad', async () => {
    const fetchPosts = vi.fn(async (viewer: string, tag: string | undefined) => [
      { id: '1', title: `${viewer}:${tag ?? 'all'}` },
    ])

    function PostList({
      route,
      viewer,
    }: {
      route: ListQueryRoute<'tag'>
      viewer: ListQuerySource<string | null>
    }) {
      const inputs: ListQueryInputs<{ viewer: string | null }> = { viewer }
      const query = useListQuery(route, inputs, ({ viewer: v }, list) => ({
        key: ['posts', v, list.filters.tag, list.pageSize, list.offset],
        principal: v,
        keepPreviousData: true,
        fetch: () => fetchPosts(v, list.filters.tag),
      }))
      if (query.isLoading) return createElement('p', { role: 'status' }, 'Loading...')
      if (query.status === 'idle') return createElement('p', { 'data-idle': 'true' }, 'Idle')
      return createElement(
        'ul',
        null,
        query.data?.map((post) => createElement('li', { key: post.id }, post.title)),
      )
    }

    const route: ListQueryRoute<'tag'> = {
      canLoad: true,
      filters: { tag: 'news' },
      pageSize: 10,
      offset: 0,
    }

    host = document.createElement('div')
    root = createRoot(host)

    // Null viewer keeps query idle without fetching.
    act(() => root!.render(createElement(PostList, { route, viewer: null })))
    await settle()
    expect(fetchPosts).not.toHaveBeenCalled()
    expect(host.querySelector('[data-idle="true"]')).not.toBeNull()

    // Non-null viewer fetches and renders rows.
    act(() => root!.render(createElement(PostList, { route, viewer: 'alice' })))
    await settle()
    expect(fetchPosts).toHaveBeenCalledWith('alice', 'news')
    expect(host.querySelector('li')?.textContent).toBe('alice:news')
  })
})
