/**
 * Observe one document from the shared cache.
 *
 * @module
 */

import { useCallback, useEffect, useMemo, useState } from 'react'

import type { QueryState } from '@molecule/app-query'
import { getQueryClient, hashQueryKey } from '@molecule/app-query'
import { useValueAtKeyChange } from '@molecule/app-react/render'

import type { QueryOptionsInput, UseQueryResult } from './types.js'

const IDLE: QueryState<never> & { isLoading: boolean } = {
  data: undefined,
  status: 'idle',
  error: undefined,
  isLoading: false,
  isFetching: false,
  updatedAt: undefined,
}

/** The last document this hook observed for one principal, and the key that produced it. */
interface LoadedDocument<T> {
  hash: string
  principal: string
  data: T
  updatedAt: QueryState<T>['updatedAt']
}

/** The key this hook observes, and the principal that was current when it started to. */
interface ObservedKey {
  hash: string
  principal: string | undefined
}

/**
 * The document for `options.key`, kept current: cached data is returned on
 * the very first render (so a warmed page never flashes a loading state),
 * a stale or missing document is fetched, and every change re-renders.
 * Pass `null` to observe nothing. A key change resets to that key's state;
 * the hook never hands a caller another key's document — unless the caller
 * opts into {@link QueryOptions.keepPreviousData}, and then only within one
 * {@link QueryOptions.principal}.
 *
 * The request is stable across re-renders — a parent state change neither
 * restarts it nor cancels it, so a response that arrives after one still
 * lands. It is aborted only when the key changes or the component unmounts
 * (the `signal` given to `options.fetch`). Use this instead of a hand-written
 * `useEffect` + `fetch`: an effect whose cleanup sets a `cancelled` flag, and
 * whose deps include a function rebuilt each render, cancels its own request
 * on every re-render and then skips the refetch.
 * An explicit `refetch()` is an awaited cache fetch; it can finish after the observer unmounts,
 * like an explicit `client.fetch(options)` caller.
 *
 * For a LIST, put the route's page, filter and selected view in the key and
 * pass `keepPreviousData` with a `principal`: a Next/Previous or filter change
 * then keeps the rows already on screen until the new page answers, instead of
 * rendering a loading state over an empty list. The key names everything the
 * answer depends on, and the app's HTTP client sends the session, so a list the
 * server can filter or personalize per viewer puts the viewer in its key and
 * passes the same value as `principal` (`'anonymous'` when signed out): an
 * account switch then drops the previous account's document immediately. Only
 * an endpoint that answers every viewer the same takes a viewer-free key with
 * `principal: 'public'`.
 *
 * For custom mutation handlers, `setData(saved)` publishes the server's response to this
 * key and every observer. Use `setData(current => next)` for a local cache update. Render
 * `data` directly; a component-local copy stops observing later server responses. Prefer
 * `createQueryResource` when the API's reads and writes can share one resource definition.
 * Mount record-dependent actions inside `QueryContent` (or an explicit non-null data branch),
 * so a visible action cannot return early because its initial record is still missing.
 * Keep loaded actions mounted during refreshes. Server-backed toggles use `useOptimisticValue`
 * from `@molecule/app-react` or `OptimisticToggleButton` from `@molecule/app-ui-react` to keep
 * their displayed label and queued clicks on the same state while a save finishes.
 *
 * @param rawOptions - Key, fetch, freshness, optional `enabled` (`false` stays idle), and optionally `principal` with
 *   `keepPreviousData`; or `null` to observe nothing.
 * @returns The document's state (`data`, `status`, `error`, `isLoading`, `isFetching`, `isPreviousData`, `updatedAt`), `setData()`, and `refetch()`.
 *   `isLoading` is `true` only during the initial load when no cached or retained previous document is available (unlike `isFetching`, which is also `true` on background refreshes and `keepPreviousData` transitions).
 *   `isPreviousData` is `true` while `data` is the previous key's document for the same principal.
 * @throws {Error} When `keepPreviousData` is set without `principal` (the
 *   hook cannot tell a route change from a principal switch, so it refuses
 *   rather than risk showing one principal's document to another).
 */
export function useQuery<T>(rawOptions: QueryOptionsInput<T>): UseQueryResult<T> {
  if (rawOptions?.keepPreviousData === true && rawOptions.principal === undefined) {
    throw new Error(
      'useQuery: keepPreviousData requires principal — the viewer the document is for (the signed-in id, "anonymous" while signed out, or "public" for an endpoint that answers every viewer the same) so a viewer switch never shows the previous document.',
    )
  }
  const options = rawOptions && rawOptions.enabled !== false ? rawOptions : null
  const hash = options ? hashQueryKey(options.key) : ''
  const principal = options?.principal
  const keepPreviousData = options?.keepPreviousData === true
  // Options are read once per key: a fresh `fetch` closure every render must
  // not resubscribe. They are the options of the render in which the key last
  // changed, kept in state, so a render React throws away (an interrupted
  // transition, a suspended tree) leaves the committed key's options.
  const stable = useValueAtKeyChange(options, [hash])
  const setData = useCallback<UseQueryResult<T>['setData']>(
    (value) => {
      if (!stable) return
      const client = getQueryClient()
      const next =
        typeof value === 'function'
          ? (value as (previous: T | undefined) => T | undefined)(client.get<T>(stable.key))
          : value
      if (next !== undefined) client.set(stable.key, next)
    },
    [stable],
  )
  const refetch = useCallback(async (): Promise<QueryState<T>> => {
    if (!stable) return IDLE as QueryState<T>
    const client = getQueryClient()
    client.invalidate(stable.key)
    try {
      await client.fetch(stable)
    } catch (_error) {
      // The cache publishes the failure to every observer. Return that state just as the
      // initial subscription does, so an event handler can safely use `void query.refetch()`.
    }
    return client.getState<T>(stable.key)
  }, [stable])
  const [state, setState] = useState<{ hash: string; value: QueryState<T> }>(() => ({
    hash,
    value: stable ? getQueryClient().getState<T>(stable.key) : (IDLE as QueryState<T>),
  }))
  // Observing nothing forgets the last key's state, so observing that key again
  // starts from the cache rather than from the state it had before.
  if (!stable && state.hash !== '') setState({ hash: '', value: IDLE as QueryState<T> })
  // A key's document belongs to the principal that was current when the hook
  // started observing that key: a principal change the key does not reflect
  // never relabels the document on screen as the new principal's.
  const [observedKey, setObservedKey] = useState<ObservedKey>({ hash, principal })
  let observed = observedKey
  if (observedKey.hash !== hash) {
    observed = { hash, principal }
    setObservedKey(observed)
  }
  // The previous document is remembered ACROSS renders, so the render that
  // first observes a new key still has the rows a person is looking at. Both
  // live in state, updated while rendering: a render React throws away
  // remembers nothing.
  const [loaded, setLoaded] = useState<LoadedDocument<T> | null>(null)

  const current =
    state.hash === hash
      ? state.value
      : stable
        ? getQueryClient().getState<T>(stable.key)
        : (IDLE as QueryState<T>)

  const previous = keepPreviousData ? loaded : null
  // One identity while a retained document is showing: the spread below would
  // otherwise hand the result memo a fresh object on every render.
  const value: QueryState<T> & { isLoading: boolean } = useMemo(
    () =>
      previous !== null &&
      previous.principal === principal &&
      previous.hash !== hash &&
      current.data === undefined &&
      (current.status === 'idle' || current.status === 'loading')
        ? {
            ...current,
            data: previous.data,
            updatedAt: previous.updatedAt,
            isPreviousData: true,
            isLoading: false,
          }
        : typeof current.isLoading === 'boolean'
          ? (current as QueryState<T> & { isLoading: boolean })
          : {
              ...current,
              isLoading: current.status === 'loading',
            },
    [previous, principal, hash, current],
  )

  // A document is remembered only as its own principal's answer. While a
  // retained previous document is showing, the memory is what makes it
  // survive the fetch; keep it until this key answers. Anything else (no
  // principal, a switch, a failure, a key observed under another principal)
  // clears it, so a later key change can never fall back to another
  // principal's document. Compared by field, since a provider may return a
  // fresh state object for the same document.
  if (value.isPreviousData !== true) {
    if (
      principal !== undefined &&
      observed.principal === principal &&
      value.data !== undefined &&
      value.status === 'success'
    ) {
      if (
        loaded === null ||
        loaded.hash !== hash ||
        loaded.principal !== principal ||
        loaded.data !== value.data ||
        loaded.updatedAt !== value.updatedAt
      ) {
        setLoaded({ hash, principal, data: value.data, updatedAt: value.updatedAt })
      }
    } else if (loaded !== null) {
      setLoaded(null)
    }
  }

  useEffect(() => {
    if (!stable) return
    const client = getQueryClient()
    return client.subscribe<T>(stable, (value) => setState({ hash, value }))
  }, [stable, hash])

  return useMemo(() => ({ ...value, setData, refetch }), [value, setData, refetch])
}
