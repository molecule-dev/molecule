/**
 * Render resource-dependent content only after its document exists.
 * @module
 */
import { createElement, Fragment, type ReactNode } from 'react'

import type { QueryContentProps, QueryRecordContentProps } from './types.js'

/** Returns true when a failed query error carries an HTTP 404 status. */
function isNotFoundError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  if ('status' in error && (error as { status?: unknown }).status === 404) return true
  if ('response' in error) {
    const response = (error as { response?: unknown }).response
    if (typeof response === 'object' && response !== null && 'status' in response) {
      return (response as { status?: unknown }).status === 404
    }
  }
  return false
}

/**
 * Renders separate, mutually exclusive `pending`, `error`, `missing`, `empty`, and loaded
 * branches so status elements never mount inside item containers or expose early clicks.
 *
 * The loaded-data branch receives a non-null document. Pending, failed initial reads and
 * missing records (loaded `null` or HTTP 404 when `missing` is provided) never mount that
 * branch, so its actions cannot swallow an early click. The `error` prop supports both the
 * portable 1-argument pattern
 * `error={(err) => <LoadErrorBanner message={err.message} onRetry={query.refetch} />}`
 * (works across current and upgraded minor versions) and the 2-argument form
 * `error={(err, retry) => <LoadErrorBanner message={err.message} onRetry={retry} />}`
 * where `retry` is bound to `query.refetch` when present and omitted when absent.
 *
 * Cached data remains mounted during refresh, including a failed refresh. Status fallbacks
 * belong outside the list or record container rendered by `children`, and so does a refresh
 * line; the default fallbacks render nothing.
 * A previous key's empty or missing document renders pending/error until the current key answers.
 * Pass `getRecordId` to bind actions to the loaded document's identity. The branch stays
 * pending without a nonempty ID and receives the ID as its second argument. Use `recordKey`
 * for an edit form or to scope the identified branch to a viewer. Changing either key
 * remounts the branch, including a switch to a record already in cache.
 *
 * @param props - Query state, loaded content and optional status fallbacks.
 * @returns Loaded content or the appropriate fallback.
 */
export const QueryContent: {
  <T, Id extends string | number>(props: QueryRecordContentProps<T, Id>): ReactNode
  <T>(props: QueryContentProps<T>): ReactNode
} = function QueryContent<T, Id extends string | number = string | number>(
  props: QueryContentProps<T> | QueryRecordContentProps<T, Id>,
): ReactNode {
  const { query, recordKey, className, pending = null, missing = null, error, empty } = props
  const wrap = (node: ReactNode): ReactNode =>
    className ? createElement('div', { className }, node) : node
  const hasMissingFallback = 'missing' in props && props.missing !== undefined
  const identified = 'getRecordId' in props
  const data = query.data
  if (
    data === undefined ||
    (query.isPreviousData &&
      (identified || recordKey !== undefined || data === null || empty?.when(data)))
  ) {
    if (query.status === 'error') {
      if (hasMissingFallback && isNotFoundError(query.error)) return wrap(missing)
      if (error) {
        const err = query.error ?? new Error('The query failed without an error.')
        const retry = typeof query.refetch === 'function' ? () => query.refetch!() : undefined
        return wrap(retry ? error(err, retry) : error(err))
      }
    }
    return wrap(pending)
  }
  if (data === null) return wrap(missing)
  let content: ReactNode
  if (identified) {
    const id = props.getRecordId(data)
    if (id == null || id === '') return wrap(pending)
    content = createElement(
      Fragment,
      { key: id },
      empty?.when(data) ? empty.render(data) : props.children(data, id),
    )
  } else {
    content = empty?.when(data)
      ? empty.render(data)
      : typeof props.children === 'function'
        ? props.children(data)
        : (props.children ?? null)
  }
  const result =
    recordKey === undefined ? content : createElement(Fragment, { key: recordKey }, content)
  return wrap(result)
}
