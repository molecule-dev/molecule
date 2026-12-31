// @vitest-environment jsdom
/**
 * Port of `query-react/src/__tests__/quickstart-contract.test.tsx`: verifies
 * the `@molecule/app-query-angular` exported contract (`ListQuerySource<T>`,
 * `ListQueryInputs`, `useQuery` with `isLoading`, and `useListQuery` gating on
 * `viewer` and `route.canLoad`).
 *
 * @module
 */
import '@angular/compiler'
import { ChangeDetectionStrategy, Component, signal } from '@angular/core'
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
import { mountComponent } from './harness.js'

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

describe('@molecule/app-query-angular exported contract and Quick Start', () => {
  it('exports ListQuerySource<T> as a direct type alias for T and accepts plain ListQueryInputs values', () => {
    // Plain values (as well as Angular signals) satisfy ListQuerySource<T>.
    const rawViewer: string | null = 'user-1'
    const sourceViewer: ListQuerySource<string | null> = rawViewer
    const signalViewer: ListQuerySource<string | null> = signal<string | null>(rawViewer)

    const inputs: ListQueryInputs<{ viewer: string | null; tag: string }> = {
      viewer: sourceViewer,
      tag: 'release',
    }
    expect(inputs).toEqual({ viewer: 'user-1', tag: 'release' })
    expect(signalViewer()).toBe('user-1')
  })

  it('renders Quick Start useQuery states accurately with isLoading', async () => {
    let resolveFetch!: (value: { name: string; description: string } | null) => void
    const fetchPkg = vi.fn(
      () =>
        new Promise<{ name: string; description: string } | null>((resolve) => {
          resolveFetch = resolve
        }),
    )

    const PackageCard = Component({
      changeDetection: ChangeDetectionStrategy.Eager,
      selector: 'mol-quickstart-package-card',
      standalone: true,
      template: `
        @if (query.status === 'error') {
          <p role="alert">Unable to load package.</p>
        } @else if (query.isLoading || query.status === 'idle') {
          <p role="status">Loading...</p>
        } @else if (!query.data) {
          <p>Package not found.</p>
        } @else {
          <article>
            <h1>{{ query.data.name }}</h1>
            <p>{{ query.data.description }}</p>
          </article>
        }
      `,
    })(
      class PackageCard {
        readonly query = useQuery<{ name: string; description: string } | null>({
          key: ['package', 'query-angular'],
          fetch: () => fetchPkg(),
        })
      },
    )

    const mounted = await mountComponent(PackageCard)
    cleanups.push(mounted.destroy)
    await mounted.settle()
    expect(mounted.host.querySelector('[role="status"]')?.textContent).toBe('Loading...')

    resolveFetch({ name: 'query-angular', description: 'Cached Angular queries.' })
    await mounted.settle()
    expect(mounted.host.querySelector('h1')?.textContent).toBe('query-angular')
    expect(mounted.host.querySelector('p')?.textContent).toBe('Cached Angular queries.')
  })

  it('executes Quick Start useListQuery pattern with plain values and gates on viewer/canLoad', async () => {
    const fetchPosts = vi.fn(async (viewer: string, tag: string | undefined) => [
      { id: '1', title: `${viewer}:${tag ?? 'all'}` },
    ])

    const canLoad = signal(true)
    const route: ListQueryRoute<'tag'> = {
      canLoad,
      filters: signal<Readonly<Record<'tag', string | undefined>>>({ tag: 'news' }),
      pageSize: signal(10),
      offset: signal(0),
    }

    let selectorIndex = 0
    async function mountPostList(viewer: ListQuerySource<string | null>) {
      const inputs: ListQueryInputs<{ viewer: string | null }> = { viewer }

      const PostList = Component({
        changeDetection: ChangeDetectionStrategy.Eager,
        selector: `mol-quickstart-post-list-${++selectorIndex}`,
        standalone: true,
        template: `
          @if (query.isLoading) {
            <p role="status">Loading...</p>
          } @else if (query.status === 'idle') {
            <p data-idle="true">Idle</p>
          } @else {
            <ul>
              @for (post of query.data ?? []; track post.id) {
                <li>{{ post.title }}</li>
              }
            </ul>
          }
        `,
      })(
        class PostList {
          readonly query = useListQuery(route, inputs, ({ viewer: v }, list) => ({
            key: ['posts', v, list.filters.tag, list.pageSize, list.offset],
            principal: v,
            keepPreviousData: true,
            fetch: () => fetchPosts(v, list.filters.tag),
          }))
        },
      )

      const mounted = await mountComponent(PostList)
      let destroyed = false
      const destroy = async () => {
        if (destroyed) return
        destroyed = true
        await mounted.destroy()
      }
      cleanups.push(destroy)
      return { ...mounted, destroy }
    }

    // Null viewer keeps query idle without fetching.
    const idleNullViewer = await mountPostList(null)
    await idleNullViewer.settle()
    expect(fetchPosts).not.toHaveBeenCalled()
    expect(idleNullViewer.host.querySelector('[data-idle="true"]')).not.toBeNull()
    await idleNullViewer.destroy()

    // canLoad: false keeps query idle even with a plain signed-in viewer.
    canLoad.set(false)
    const gated = await mountPostList('alice')
    await gated.settle()
    expect(fetchPosts).not.toHaveBeenCalled()
    expect(gated.host.querySelector('[data-idle="true"]')).not.toBeNull()

    // Setting canLoad to true fetches and renders rows.
    canLoad.set(true)
    await gated.settle()
    expect(fetchPosts).toHaveBeenCalledWith('alice', 'news')
    expect(gated.host.querySelector('li')?.textContent).toBe('alice:news')
  })
})
