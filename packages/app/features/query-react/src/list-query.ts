/**
 * `useListQuery`: one cached read driven by a URL list route.
 *
 * @module
 */
import type { QueryOptions } from '@molecule/app-query'

import type { UseQueryResult } from './types.js'
import { useQuery } from './useQuery.js'

/**
 * One input of {@link useListQuery}, exported from `@molecule/app-query-react`
 * (not `@molecule/app-query`).
 *
 * In React, `ListQuerySource<T>` is a direct type alias for `T` (plain values
 * read afresh on every render, with no ref, accessor, store, or signal wrapper).
 */
export type ListQuerySource<T> = T

/**
 * Input record for {@link useListQuery}, mapping each key of `Values` to
 * {@link ListQuerySource} (identical to `Readonly<Values>` in React).
 * Must include `viewer: string | null` (`null` while auth is restoring).
 */
export type ListQueryInputs<Values> = {
  readonly [Key in keyof Values]: ListQuerySource<Values[Key]>
}

/**
 * The list route shape {@link useListQuery} reads (`{ canLoad, filters, pageSize, offset }`).
 * `useListRoute` from `@molecule/app-react` returns these fields (and more),
 * so pass its result directly.
 */
export interface ListQueryRoute<Filter extends string = string> {
  /** False while a protected view waits for auth, is signed out, or is unavailable. */
  readonly canLoad: boolean
  /** The current URL filter values. */
  readonly filters: Readonly<Record<Filter, string | undefined>>
  /** The configured items per page. */
  readonly pageSize: number
  /** The zero-indexed item offset for the API request. */
  readonly offset: number
}

/** The route's current values, as `read` receives them. */
export interface ListQueryState<Filter extends string = string> {
  /** The current URL filter values. */
  readonly filters: Readonly<Record<Filter, string | undefined>>
  /** The configured items per page. */
  readonly pageSize: number
  /** The zero-indexed item offset for the API request. */
  readonly offset: number
}

/**
 * Observe the page a URL list route points at. Exported from
 * `@molecule/app-query-react`.
 *
 * `read` receives the plain current values from `inputs` (with `viewer`
 * narrowed to `string`) plus `list: ListQueryState<Filter>` (`{ filters,
 * pageSize, offset }`). While `inputs.viewer === null` (auth restoring) or
 * `!route.canLoad`, passes `null` to {@link useQuery} so the observer stays
 * idle (`status: 'idle'`, `isLoading: false`, no request). Changing any input
 * or route field moves the same observer to the new key.
 *
 * @example
 * ```tsx
 * const route = useListRoute({ pageSize: 10, filters: { tag: {} } })
 * const query = useListQuery(route, { viewer, params }, ({ viewer, params }, list) =>
 *   articles.list(viewer, { ...params, tag: list.filters.tag, limit: list.pageSize, offset: list.offset }),
 * )
 * ```
 *
 * @param route - The list route (`ListQueryRoute<Filter>`), usually `useListRoute(...)` from `@molecule/app-react`.
 * @param inputs - Plain input values (`ListQueryInputs<Values>`); `viewer` is the signed-in user's id, `'anonymous'`, or `null` while auth is restoring.
 * @param read - Builds the page's `QueryOptions<T>`, e.g. `articles.list(...)` or `articles.listPage(...)`.
 * @returns The {@link UseQueryResult} state (`data`, `status`, `error`, `isLoading`, `isFetching`, `isPreviousData`, `setData`, `refetch`).
 */
export function useListQuery<
  T,
  Values extends { viewer: string | null },
  Filter extends string = string,
>(
  route: ListQueryRoute<Filter>,
  inputs: ListQueryInputs<Values>,
  read: (values: Values & { viewer: string }, list: ListQueryState<Filter>) => QueryOptions<T>,
): UseQueryResult<T> {
  const values: Values = inputs
  const { viewer } = values
  return useQuery<T>(
    viewer === null || !route.canLoad
      ? null
      : read(
          { ...values, viewer },
          { filters: route.filters, pageSize: route.pageSize, offset: route.offset },
        ),
  )
}
