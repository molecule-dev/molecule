// @vitest-environment jsdom
/**
 * Port of `query-react/src/__tests__/quickstart-contract.test.tsx`: verifies
 * the `@molecule/app-query-vue` exported contract (`ListQuerySource<T>`,
 * `ListQueryInputs`, `useQuery` with `isLoading`, and `useListQuery` gating on
 * `viewer` and `route.canLoad`).
 *
 * @module
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, ref } from 'vue'

import { resetQueryClient, setProvider } from '@molecule/app-query'
import { provider as memoryProvider } from '@molecule/app-query-memory'

import {
  type ListQueryInputs,
  type ListQueryRoute,
  type ListQuerySource,
  useListQuery,
  useQuery,
} from '../index.js'
import { mountApp, settle, unmountAll } from './helpers.js'

beforeAll(() => {
  setProvider(memoryProvider)
})

beforeEach(() => {
  resetQueryClient()
})

afterEach(async () => {
  await unmountAll()
})

describe('@molecule/app-query-vue exported contract and Quick Start', () => {
  it('exports ListQuerySource<T> as a direct type alias for T and accepts plain ListQueryInputs values', () => {
    // Plain values (as well as Vue refs and getters) satisfy ListQuerySource<T>.
    const rawViewer: string | null = 'user-1'
    const sourceViewer: ListQuerySource<string | null> = rawViewer
    const reactiveViewer: ListQuerySource<string | null> = ref<string | null>(rawViewer)
    const getterViewer: ListQuerySource<string | null> = () => rawViewer

    const inputs: ListQueryInputs<{ viewer: string | null; tag: string }> = {
      viewer: sourceViewer,
      tag: 'release',
    }
    expect(inputs).toEqual({ viewer: 'user-1', tag: 'release' })
    expect(reactiveViewer).toBeDefined()
    expect(typeof getterViewer).toBe('function')
  })

  it('renders Quick Start useQuery states accurately with isLoading', async () => {
    let resolveFetch!: (value: { name: string; description: string } | null) => void
    const fetchPkg = vi.fn(
      () =>
        new Promise<{ name: string; description: string } | null>((resolve) => {
          resolveFetch = resolve
        }),
    )

    const mounted = mountApp(() => {
      const query = useQuery<{ name: string; description: string } | null>({
        key: ['package', 'query-vue'],
        fetch: () => fetchPkg(),
      })
      return () => {
        const { data, status, isLoading } = query.value
        if (status === 'error') return h('p', { role: 'alert' }, 'Unable to load package.')
        if (isLoading || status === 'idle') return h('p', { role: 'status' }, 'Loading...')
        if (!data) return h('p', null, 'Package not found.')
        return h('article', null, [h('h1', null, data.name), h('p', null, data.description)])
      }
    })

    await settle()
    expect(mounted.host.querySelector('[role="status"]')?.textContent).toBe('Loading...')

    resolveFetch({ name: 'query-vue', description: 'Cached Vue queries.' })
    await settle()
    expect(mounted.host.querySelector('h1')?.textContent).toBe('query-vue')
    expect(mounted.host.querySelector('p')?.textContent).toBe('Cached Vue queries.')
  })

  it('executes Quick Start useListQuery pattern with plain values and gates on viewer/canLoad', async () => {
    const fetchPosts = vi.fn(async (viewer: string, tag: string | undefined) => [
      { id: '1', title: `${viewer}:${tag ?? 'all'}` },
    ])

    function mountPostList(route: ListQueryRoute<'tag'>, viewer: ListQuerySource<string | null>) {
      return mountApp(() => {
        const inputs: ListQueryInputs<{ viewer: string | null }> = { viewer }
        const query = useListQuery(route, inputs, ({ viewer: v }, list) => ({
          key: ['posts', v, list.filters.tag, list.pageSize, list.offset],
          principal: v,
          keepPreviousData: true,
          fetch: () => fetchPosts(v, list.filters.tag),
        }))
        return () => {
          if (query.value.isLoading) return h('p', { role: 'status' }, 'Loading...')
          if (query.value.status === 'idle') return h('p', { 'data-idle': 'true' }, 'Idle')
          return h(
            'ul',
            null,
            query.value.data?.map((post) => h('li', { key: post.id }, post.title)),
          )
        }
      })
    }

    const loadableRoute: ListQueryRoute<'tag'> = {
      canLoad: true,
      filters: { tag: 'news' },
      pageSize: 10,
      offset: 0,
    }
    const gatedRoute: ListQueryRoute<'tag'> = {
      canLoad: false,
      filters: { tag: 'news' },
      pageSize: 10,
      offset: 0,
    }

    // Null viewer keeps query idle without fetching.
    const idleNullViewer = mountPostList(loadableRoute, null)
    await settle()
    expect(fetchPosts).not.toHaveBeenCalled()
    expect(idleNullViewer.host.querySelector('[data-idle="true"]')).not.toBeNull()
    await idleNullViewer.unmount()

    // canLoad: false keeps query idle even with a plain signed-in viewer.
    const idleCannotLoad = mountPostList(gatedRoute, 'alice')
    await settle()
    expect(fetchPosts).not.toHaveBeenCalled()
    expect(idleCannotLoad.host.querySelector('[data-idle="true"]')).not.toBeNull()
    await idleCannotLoad.unmount()

    // Non-null viewer with canLoad: true fetches and renders rows.
    const loaded = mountPostList(loadableRoute, 'alice')
    await settle()
    expect(fetchPosts).toHaveBeenCalledWith('alice', 'news')
    expect(loaded.host.querySelector('li')?.textContent).toBe('alice:news')
  })
})
