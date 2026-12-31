// @vitest-environment jsdom
/**
 * Port of `query-react/src/__tests__/quickstart-contract.test.tsx`: verifies
 * the `@molecule/app-query-solid` exported contract (`ListQuerySource<T>`,
 * `ListQueryInputs`, `useQuery` with `isLoading`, and `useListQuery` gating on
 * `viewer` and `route.canLoad`).
 *
 * @module
 */
import { createSignal, For, Match, Switch } from 'solid-js'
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
import { mountComponent, settle, unmountAll } from './helpers.jsx'

beforeAll(() => {
  setProvider(memoryProvider)
})

beforeEach(() => {
  resetQueryClient()
})

afterEach(async () => {
  await unmountAll()
})

describe('@molecule/app-query-solid exported contract and Quick Start', () => {
  it('exports ListQuerySource<T> as a direct type alias for T and accepts plain ListQueryInputs values', () => {
    // Plain values (as well as Solid accessors) satisfy ListQuerySource<T>.
    const rawViewer: string | null = 'user-1'
    const sourceViewer: ListQuerySource<string | null> = rawViewer
    const accessorViewer: ListQuerySource<string | null> = () => rawViewer

    const inputs: ListQueryInputs<{ viewer: string | null; tag: string }> = {
      viewer: sourceViewer,
      tag: 'release',
    }
    expect(inputs).toEqual({ viewer: 'user-1', tag: 'release' })
    expect(typeof accessorViewer).toBe('function')
  })

  it('renders Quick Start useQuery states accurately with isLoading', async () => {
    let resolveFetch!: (value: { name: string; description: string } | null) => void
    const fetchPkg = vi.fn(
      () =>
        new Promise<{ name: string; description: string } | null>((resolve) => {
          resolveFetch = resolve
        }),
    )

    function PackageCard(props: { name: string }) {
      const query = useQuery<{ name: string; description: string } | null>(() => ({
        key: ['package', props.name],
        fetch: () => fetchPkg(),
      }))
      return (
        <Switch fallback={<p>Package not found.</p>}>
          <Match when={query.status === 'error'}>
            <p role="alert">Unable to load package.</p>
          </Match>
          <Match when={query.isLoading || query.status === 'idle'}>
            <p role="status">Loading...</p>
          </Match>
          <Match when={query.data}>
            {(doc) => (
              <article>
                <h1>{doc().name}</h1>
                <p>{doc().description}</p>
              </article>
            )}
          </Match>
        </Switch>
      )
    }

    const mounted = mountComponent(() => <PackageCard name="query-solid" />)
    await settle()
    expect(mounted.host.querySelector('[role="status"]')?.textContent).toBe('Loading...')

    resolveFetch({ name: 'query-solid', description: 'Cached Solid queries.' })
    await settle()
    expect(mounted.host.querySelector('h1')?.textContent).toBe('query-solid')
    expect(mounted.host.querySelector('p')?.textContent).toBe('Cached Solid queries.')
  })

  it('executes Quick Start useListQuery pattern with plain values and gates on viewer/canLoad', async () => {
    const fetchPosts = vi.fn(async (viewer: string, tag: string | undefined) => [
      { id: '1', title: `${viewer}:${tag ?? 'all'}` },
    ])

    function PostList(props: {
      route: ListQueryRoute<'tag'>
      viewer: ListQuerySource<string | null>
    }) {
      const inputs: ListQueryInputs<{ viewer: string | null }> = { viewer: props.viewer }
      const query = useListQuery(props.route, inputs, ({ viewer: v }, list) => ({
        key: ['posts', v, list.filters.tag, list.pageSize, list.offset],
        principal: v,
        keepPreviousData: true,
        fetch: () => fetchPosts(v, list.filters.tag),
      }))
      return (
        <Switch
          fallback={
            <ul>
              <For each={query.data ?? []}>{(post) => <li>{post.title}</li>}</For>
            </ul>
          }
        >
          <Match when={query.isLoading}>
            <p role="status">Loading...</p>
          </Match>
          <Match when={query.status === 'idle'}>
            <p data-idle="true">Idle</p>
          </Match>
        </Switch>
      )
    }

    const [canLoad, setCanLoad] = createSignal(true)
    const [filters] = createSignal<Readonly<Record<'tag', string | undefined>>>({ tag: 'news' })
    const [pageSize] = createSignal(10)
    const [offset] = createSignal(0)
    const route: ListQueryRoute<'tag'> = { canLoad, filters, pageSize, offset }

    // Null viewer keeps query idle without fetching.
    const idleNullViewer = mountComponent(() => <PostList route={route} viewer={null} />)
    await settle()
    expect(fetchPosts).not.toHaveBeenCalled()
    expect(idleNullViewer.host.querySelector('[data-idle="true"]')).not.toBeNull()
    await idleNullViewer.unmount()

    // canLoad: false keeps query idle even with a plain signed-in viewer.
    setCanLoad(false)
    const idleCannotLoad = mountComponent(() => <PostList route={route} viewer="alice" />)
    await settle()
    expect(fetchPosts).not.toHaveBeenCalled()
    expect(idleCannotLoad.host.querySelector('[data-idle="true"]')).not.toBeNull()

    // Flipping canLoad to true with plain viewer fetches and renders rows.
    setCanLoad(true)
    await settle()
    expect(fetchPosts).toHaveBeenCalledWith('alice', 'news')
    expect(idleCannotLoad.host.querySelector('li')?.textContent).toBe('alice:news')
  })
})
