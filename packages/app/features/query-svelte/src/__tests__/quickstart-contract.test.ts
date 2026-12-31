// @vitest-environment jsdom
/**
 * Port of `query-react/src/__tests__/quickstart-contract.test.tsx`: verifies
 * the `@molecule/app-query-svelte` exported contract (`ListQuerySource<T>`,
 * `ListQueryInputs`, `useQuery` with `isLoading`, and `useListQuery` gating on
 * `viewer` and `route.canLoad`).
 *
 * @module
 */
import { flushSync, mount, unmount } from 'svelte'
import { readable, writable } from 'svelte/store'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetQueryClient, setProvider } from '@molecule/app-query'
import { provider as memoryProvider } from '@molecule/app-query-memory'

import type { ListQueryInputs, ListQueryRoute, ListQuerySource } from '../index.js'
import { settle } from './helpers/harness.js'
import QuickstartPackageCard from './helpers/QuickstartPackageCard.svelte'
import QuickstartPostList from './helpers/QuickstartPostList.svelte'

beforeAll(() => {
  setProvider(memoryProvider)
})

beforeEach(() => {
  resetQueryClient()
})

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

describe('@molecule/app-query-svelte exported contract and Quick Start', () => {
  it('exports ListQuerySource<T> as a direct type alias for T and accepts plain ListQueryInputs values', () => {
    // Plain values (as well as Svelte readable stores) satisfy ListQuerySource<T>.
    const rawViewer: string | null = 'user-1'
    const sourceViewer: ListQuerySource<string | null> = rawViewer
    const storeViewer: ListQuerySource<string | null> = readable<string | null>(rawViewer)

    const inputs: ListQueryInputs<{ viewer: string | null; tag: string }> = {
      viewer: sourceViewer,
      tag: 'release',
    }
    expect(inputs).toEqual({ viewer: 'user-1', tag: 'release' })
    expect(typeof storeViewer.subscribe).toBe('function')
  })

  it('renders Quick Start useQuery states accurately with isLoading', async () => {
    let resolveFetch!: (value: { name: string; description: string } | null) => void
    const fetchPkg = vi.fn(
      () =>
        new Promise<{ name: string; description: string } | null>((resolve) => {
          resolveFetch = resolve
        }),
    )

    const host = document.createElement('div')
    document.body.append(host)
    const instance = mount(QuickstartPackageCard, {
      target: host,
      props: { name: 'query-svelte', fetchPkg },
    })
    flushSync()
    cleanups.push(async () => {
      await unmount(instance)
      host.remove()
    })

    await settle()
    expect(host.querySelector('[role="status"]')?.textContent).toBe('Loading...')

    resolveFetch({ name: 'query-svelte', description: 'Cached Svelte queries.' })
    await settle()
    expect(host.querySelector('h1')?.textContent).toBe('query-svelte')
    expect(host.querySelector('p')?.textContent).toBe('Cached Svelte queries.')
  })

  it('executes Quick Start useListQuery pattern with plain values and gates on viewer/canLoad', async () => {
    const fetchPosts = vi.fn(async (viewer: string, tag: string | undefined) => [
      { id: '1', title: `${viewer}:${tag ?? 'all'}` },
    ])

    const canLoad = writable(true)
    const route: ListQueryRoute<'tag'> = {
      canLoad,
      filters: readable<Readonly<Record<'tag', string | undefined>>>({ tag: 'news' }),
      pageSize: readable(10),
      offset: readable(0),
    }

    const mountList = (viewer: ListQuerySource<string | null>) => {
      const host = document.createElement('div')
      document.body.append(host)
      const instance = mount(QuickstartPostList, {
        target: host,
        props: { route, viewer, fetchPosts },
      })
      flushSync()
      let destroyed = false
      const destroy = async () => {
        if (destroyed) return
        destroyed = true
        await unmount(instance)
        host.remove()
      }
      cleanups.push(destroy)
      return { host, destroy }
    }

    // Null viewer keeps query idle without fetching.
    const idleNullViewer = mountList(null)
    await settle()
    expect(fetchPosts).not.toHaveBeenCalled()
    expect(idleNullViewer.host.querySelector('[data-idle="true"]')).not.toBeNull()
    await idleNullViewer.destroy()

    // canLoad: false keeps query idle even with a plain signed-in viewer.
    canLoad.set(false)
    const gated = mountList('alice')
    await settle()
    expect(fetchPosts).not.toHaveBeenCalled()
    expect(gated.host.querySelector('[data-idle="true"]')).not.toBeNull()

    // Setting canLoad to true fetches and renders rows.
    canLoad.set(true)
    await settle()
    expect(fetchPosts).toHaveBeenCalledWith('alice', 'news')
    expect(gated.host.querySelector('li')?.textContent).toBe('alice:news')
  })
})
