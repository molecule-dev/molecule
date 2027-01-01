<!--
  QueryContent: the Svelte counterpart of `@molecule/app-query-react`'s
  `QueryContent`. Renders the children snippet only for a loaded, non-null
  document. The loaded-data branch receives a non-null document; pending,
  failed initial reads and missing records (loaded `null` or HTTP 404 when
  `missing` is provided) never mount that branch, so its actions cannot swallow
  an early click. The `error` snippet supports both the portable 1-argument
  pattern `{#snippet error(err)}<LoadErrorBanner message={err.message} onRetry={$query.refetch} />{/snippet}`
  (works across current and upgraded minor versions) and the 2-argument form
  `{#snippet error(err, retry)}<LoadErrorBanner message={err.message} onRetry={retry} />{/snippet}`
  where `retry` is bound to `query.refetch` when present and omitted when absent.
  Cached data remains mounted during refresh, including a failed
  refresh. Status fallbacks belong outside the list or record container rendered
  by `children`, and so does a refresh line; the default fallbacks render
  nothing. Headless: it owns no translations and no styling. A previous key's
  empty or missing document renders pending/error until the current key answers.
  Pass `recordKey` for an edit form: the form mounts with the current record and
  resets when its identity changes, including a switch to a record already in
  cache. Pass `getRecordId` to bind actions to the loaded document's identity:
  the branch stays pending without a nonempty ID and receives the ID as its
  second argument.
-->
<script lang="ts" generics="T">
  import type { Snippet } from 'svelte'
  import { type Readable, readonly, writable } from 'svelte/store'

  import type { QueryState } from '@molecule/app-query'

  import type { QueryContentContext, QueryContentErrorRetry, QueryContentProps } from './types.js'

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

  /** The part of a query state this component renders from. */
  type QueryView = Pick<QueryState<T>, 'data' | 'status' | 'error' | 'isPreviousData'> & {
    refetch?: QueryContentErrorRetry
  }
  /**
   * The props this component takes: the read-only shape plus the optional
   * identity binder. `children` declares an optional second argument, so one
   * snippet shape serves both branches: the verified ID is passed only when
   * `getRecordId` is set. (The record-bound contract itself is
   * `QueryRecordContentProps` in `./types.js`.) The type is inline because
   * svelte2tsx exposes the component's parameter type.
   */
  let props: Omit<QueryContentProps<T>, 'children'> & {
    /** Extracts the ID from the loaded document; null, undefined and '' are pending. */
    getRecordId?: (data: QueryContentContext<T>) => string | number | null | undefined
    /** Receives the document, and the verified ID when `getRecordId` is set, or static content. */
    children?: Snippet<[QueryContentContext<T>, (string | number)?]> | Snippet | string
  } = $props()

  const className = $derived(props.className)

  /**
   * The state as a readable store, whichever prop form arrived: the store
   * `useQuery` returned is observed as it is, and a plain state object (the
   * React prop's shape) is wrapped, so both
   * `<QueryContent query={query}>` and `query={$query}` follow the query.
   */
  const view: Readable<QueryView> = $derived(
    typeof (props.query as Partial<Readable<QueryView>>).subscribe === 'function'
      ? (props.query as Readable<QueryView>)
      : readonly(writable(props.query as QueryView)),
  )

  /** Optional bound retry callback derived from the current query view. */
  const errorRetry: QueryContentErrorRetry | undefined = $derived.by(() => {
    const current = $view
    return typeof current.refetch === 'function' ? () => current.refetch!() : undefined
  })

  /** Whether the props bind the branch to the loaded document's identity. */
  const identified = $derived(typeof props.getRecordId === 'function')

  /** The valid identity of the loaded document: absent, null and '' are pending. */
  const recordId = $derived.by(() => {
    const getRecordId = props.getRecordId
    if (typeof getRecordId !== 'function') return undefined
    const data = $view.data
    if (data === undefined || data === null) return undefined
    const id = getRecordId(data)
    return id == null || id === '' ? undefined : id
  })
</script>

{#snippet branch()}
  {#if $view.data === undefined || ($view.isPreviousData && (identified || props.recordKey !== undefined || $view.data === null || (props.empty?.when($view.data) ?? false)))}
    {#if $view.status === 'error'}
      {#if props.missing !== undefined && isNotFoundError($view.error)}
        {#if props.missing}{@render props.missing?.()}{/if}
      {:else if props.error}
        {#if errorRetry}
          {@render props.error?.(
            $view.error ?? new Error('The query failed without an error.'),
            errorRetry,
          )}
        {:else}
          {@render props.error?.($view.error ?? new Error('The query failed without an error.'))}
        {/if}
      {:else if props.pending}
        {@render props.pending?.()}
      {/if}
    {:else if props.pending}
      {@render props.pending?.()}
    {/if}
  {:else if $view.data === null}
    {#if props.missing}{@render props.missing?.()}{/if}
  {:else if identified}
    {#if recordId === undefined}
      {#if props.pending}{@render props.pending?.()}{/if}
    {:else}
      <!-- Keyed by the ID inside the viewer key, so either change starts the
           loaded branch fresh (React's nested keyed Fragments). -->
      {#key props.recordKey}
        {#key recordId}
          {#if props.empty?.when($view.data)}
            {@render props.empty.render?.($view.data)}
          {:else if typeof props.children === 'function'}
            {@render props.children?.($view.data, recordId)}
          {:else if props.children !== undefined && props.children !== null}
            {props.children}
          {/if}
        {/key}
      {/key}
    {/if}
  {:else if props.recordKey !== undefined}
    <!-- Keyed, so a changed record starts the loaded branch fresh (React's keyed Fragment). -->
    {#key props.recordKey}
      {#if props.empty?.when($view.data)}
        {@render props.empty.render?.($view.data)}
      {:else if typeof props.children === 'function'}
        {@render props.children?.($view.data)}
      {:else if props.children !== undefined && props.children !== null}
        {props.children}
      {/if}
    {/key}
  {:else if props.empty?.when($view.data)}
    {@render props.empty.render?.($view.data)}
  {:else if typeof props.children === 'function'}
    {@render props.children?.($view.data)}
  {:else if props.children !== undefined && props.children !== null}
    {props.children}
  {/if}
{/snippet}

{#if className}
  <div class={className}>{@render branch?.()}</div>
{:else}
  {@render branch?.()}
{/if}
