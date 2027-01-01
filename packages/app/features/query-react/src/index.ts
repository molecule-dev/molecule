/**
 * React hooks for `@molecule/app-query`.
 *
 * **Load page data with {@link useQuery}, not `fetch` inside a `useEffect`.** A hand-written load
 * effect that cancels its request on cleanup (a `cancelled` flag, or an `AbortController`) re-runs
 * its cleanup on EVERY re-render whenever one of its dependencies is a function created inline each
 * render (`const [messages, setError] = useApiErrors()` returning arrow functions is the usual
 * source). The effect's own guard (`if (loaded.current === slug) return`) then returns without
 * refetching, so the response is discarded whenever it arrives after a re-render: always on a
 * remote server, never on localhost, which is why the page passes locally and fails on the live URL.
 * `useQuery` subscribes once per key, keeps its request stable across re-renders, and aborts it
 * only when the key changes or the page unmounts.
 *
 * {@link useQuery} observes one document from the app's shared cache and
 * returns cached data on the first render; {@link usePrefetch} and
 * {@link intentPrefetchProps} warm a document when a person is about to
 * open it. Together they make a detail page open with no loading state.
 *
 * This package needs a bonded client: install `@molecule/app-query` with a bond
 * (`@molecule/app-query-memory`, or `@molecule/app-query-tanstack`) and call the bond's
 * `setProvider(provider)` once at startup (the scaffold's `app/src/bonds/` does this).
 *
 * **Editing a loaded record? Mount the form inside `QueryContent` with `recordKey`.**
 * Its child receives the current document. Initialize local draft state or
 * `useForm({ defaultValues })` in that child form. A different record starts a
 * new draft, including when it is cached, and same-record refreshes preserve typing.
 * Render a create form from its static defaults.
 *
 * **Keep displayed records on the query cache.** Render `query.data` directly. A custom
 * mutation handler publishes its saved response with `query.setData(saved)`; every observer
 * and the next visit receive it, and subsequent refreshes still update the view. A local
 * `useState` copy hydrated only once per record hides later query answers. Editable form
 * drafts remain local until saved. Prefer {@link createQueryResource} for a complete resource;
 * its writes already publish the response and refresh its tracked collections.
 *
 * ### Core Hooks & List Query Contract
 *
 * - **`useQuery<T>(options: QueryOptionsInput<T>): UseQueryResult<T>`:** accepts
 *   `(QueryOptions<T> & { enabled?: boolean }) | null` (passing `null` or `enabled: false` stays
 *   idle with `isLoading: false` and sends no request). Returns
 *   `{ data, status, error, isLoading, isFetching, isPreviousData, updatedAt, setData, refetch }`.
 *   `isLoading` is `true` ONLY during the initial load when no document is available yet (not
 *   cached and not showing retained `keepPreviousData`), whereas `isFetching` is also `true`
 *   during background refreshes and `keepPreviousData` page transitions. Setting
 *   `keepPreviousData: true` requires `principal` (throws otherwise).
 * - **`useListQuery<T, Values extends { viewer: string | null }, Filter extends string = string>(route, inputs, read): UseQueryResult<T>`:**
 *   exported from `@molecule/app-query-react`. Observes a URL-driven list route
 *   (`ListQueryRoute<Filter>`: `{ canLoad, filters, pageSize, offset }`, directly compatible with
 *   `useListRoute()` from `@molecule/app-react`). Stays disabled (`null`, `status: 'idle'`,
 *   `isLoading: false`) while `inputs.viewer === null` or `!route.canLoad`, otherwise calls
 *   `read(values, list)` with non-null `values.viewer: string` and
 *   `list: ListQueryState<Filter>` (`{ filters, pageSize, offset }`).
 * - **`ListQuerySource<T>` and `ListQueryInputs<Values>`:** exported from
 *   `@molecule/app-query-react` (not `@molecule/app-query`). In React, `ListQuerySource<T>` is a
 *   direct type alias for `T` (`type ListQuerySource<T> = T`), so `ListQueryInputs<Values>`
 *   accepts plain values directly on every render (`{ viewer, ...extra }`, with no signals,
 *   refs, or getter wrappers).
 *
 * ### Compact `QueryResource` Contract
 *
 * - **`createQueryResource<T, Create, Update>(config)`** returns `QueryResource<T, Create, Update>`:
 *   - `list(viewer, params?) => QueryOptions<T[]>` (cache key `[name, viewer, 'list', params]`; passes directly to `useQuery`).
 *   - `listPage<Page>(viewer, params, readPage, path?, removeFromPage?) => QueryOptions<Page>` (cache key `[name, viewer, 'list', 'page', path, params]`; passes directly to `useQuery` for paginated envelopes like `{ data, total, limit, offset }`, sharing mutation refresh and viewer isolation).
 *   - `detail(viewer, id) => QueryOptions<T | null> | null` (cache key `[name, viewer, 'detail', id]`; returns `null` when `id` is `null`, `undefined`, or `''` so `useQuery(null)` stays disabled; HTTP 404 resolves to `null`).
 *   - **Viewer identity:** pass `viewer` (`user ? String(user.id) : 'anonymous'`) on every read and write so keys and `principal` isolate cached data per account. Pass `null` to `useQuery` while auth is still `'loading'`.
 *   - **Promise-returning writes and invalidation:** `create(viewer, input): Promise<T>`, `update(viewer, id, input): Promise<T>`, `remove(viewer, id): Promise<void>`, `toggle(viewer, id, action, on): Promise<T>`, and `refresh(viewer): Promise<void>` update `[name, viewer, 'detail', id]`, apply `removeFromPage` on deletion, call `getQueryClient().invalidate([name, viewer, 'list'])` (prefix-matching both `list` and `listPage`), and refetch up to 4 most recent tracked lists for `viewer`.
 *
 * ### `QueryContent` & Direct Cache Client Contract
 *
 * - **`QueryContent` props:** `query` (`Pick<QueryState<T>, 'data' | 'status' | 'error' | 'isPreviousData'> & { refetch?: () => Promise<unknown> }`), `children` (`ReactNode | ((data: NonNullable<T>) => ReactNode)`, or `(data: NonNullable<T>, id: Id) => ReactNode` when `getRecordId` is passed), `pending?: ReactNode`, `missing?: ReactNode` (loaded `null` or HTTP `404`), `error?: (error: Error, retry?: () => Promise<unknown>) => ReactNode` (prefer the portable 1-argument pattern `error={(err) => <LoadErrorBanner message={err.message} onRetry={query.refetch} />}` so code works across both current and upgraded minor versions; an optional second `retry` parameter bound to `query.refetch` is also passed when `query.refetch` is present and omitted when absent), `empty?: { when: (data: NonNullable<T>) => boolean; render: (data: NonNullable<T>) => ReactNode }` (exclusive with `children`, keeping pending/error/empty/loaded states separate and outside item selectors), `getRecordId?: (data: NonNullable<T>) => Id | null | undefined`, `recordKey?: Key` (remounts branch on change and excludes `isPreviousData`), `className?: string`.
 * - **Pagination beside `QueryContent`:** render `<Pagination>` as a sibling outside `QueryContent`'s loaded `children` (gated on `totalPages > 1 || list.page > 1`) so an empty page 2+ still offers Previous/First navigation.
 * - **`getQueryClient()` (from `@molecule/app-query`):** `getQueryClient().invalidate(prefix)` marks every cached key starting with `prefix` stale for the next `fetch`/`subscribe` (does NOT refetch an already-mounted observer; use `query.refetch()` or `getQueryClient().fetch(options)` to reload mounted pages). Also exposes `get(key)`, `getState(key)`, `set(key, data)`, `fetch(options)`, `prefetch(options)`, and `clear()`.
 *
 * @example
 * ```tsx
 * import { getClient } from '@molecule/app-http'
 * import { QueryContent, useQuery } from '@molecule/app-query-react'
 *
 * interface Pkg { name: string; description: string }
 *
 * export function PackageCard({ name }: { name: string }) {
 *   const query = useQuery<Pkg | null>({
 *     key: ['package', name],
 *     fetch: async (signal: AbortSignal) =>
 *       (await getClient().get<Pkg>(`/api/packages/${encodeURIComponent(name)}`, { signal })).data,
 *   })
 *   return (
 *     <QueryContent
 *       query={query}
 *       pending={<p role="status">Loading...</p>}
 *       missing={<p>Package not found.</p>}
 *       error={(err) => (
 *         <div role="alert">
 *           <p>{err.message}</p>
 *           <button type="button" onClick={() => void query.refetch()}>Retry</button>
 *         </div>
 *       )}
 *     >
 *       {(pkg) => <article><h1>{pkg.name}</h1><p>{pkg.description}</p></article>}
 *     </QueryContent>
 *   )
 * }
 * ```
 *
 * @example
 * ```tsx
 * // URL-driven list query: ListQuerySource<T> is a direct alias for T in React,
 * // so useListQuery takes plain values directly (no signals or getter wrappers).
 * import { getClient, unwrapList } from '@molecule/app-http'
 * import {
 *   type ListQueryInputs,
 *   type ListQueryRoute,
 *   type ListQuerySource,
 *   useListQuery,
 * } from '@molecule/app-query-react'
 *
 * interface Post {
 *   id: string
 *   title: string
 * }
 *
 * export function PostList({ route, viewer }: { route: ListQueryRoute<'tag'>; viewer: ListQuerySource<string | null> }) {
 *   const inputs: ListQueryInputs<{ viewer: string | null }> = { viewer }
 *   const query = useListQuery(route, inputs, ({ viewer: v }, list) => ({
 *     key: ['posts', v, list.filters.tag, list.pageSize, list.offset],
 *     principal: v,
 *     keepPreviousData: true,
 *     fetch: async (signal: AbortSignal) =>
 *       unwrapList<Post>(
 *         await getClient().get('/api/posts', {
 *           signal,
 *           params: { tag: list.filters.tag, limit: list.pageSize, offset: list.offset },
 *         }),
 *       ),
 *   }))
 *   if (query.status === 'error') {
 *     return (
 *       <div role="alert">
 *         <p>Unable to load posts.</p>
 *         <button type="button" onClick={() => void query.refetch()}>Retry</button>
 *       </div>
 *     )
 *   }
 *   if (query.isLoading) return <p role="status">Loading...</p>
 *   return <ul>{query.data?.map((post) => <li key={post.id}>{post.title}</li>)}</ul>
 * }
 * ```
 *
 * @example
 * ```tsx
 * // Link intent prefetching and 404 handling:
 * import { getClient, isHttpError } from '@molecule/app-http'
 * import { intentPrefetchProps, useQuery } from '@molecule/app-query-react'
 * import { useTranslation } from '@molecule/app-react'
 * import { Link } from '@molecule/app-react/link'
 *
 * interface PackageDocument {
 *   name: string
 *   description: string
 * }
 *
 * const packageQuery = (name: string) => ({
 *   key: ['package', name],
 *   fetch: async (signal: AbortSignal): Promise<PackageDocument | null> => {
 *     try {
 *       const response = await getClient().get<PackageDocument | null>(
 *         `/data/packages/${encodeURIComponent(name)}.json`,
 *         { signal },
 *       )
 *       return response.data
 *     } catch (error) {
 *       if (isHttpError(error) && error.status === 404) return null
 *       throw error
 *     }
 *   },
 * })
 *
 * function PackageLink({ name }: { name: string }) {
 *   return <Link to={`/packages/${name}`} {...intentPrefetchProps(packageQuery(name))}>{name}</Link>
 * }
 *
 * function PackagePage({ name }: { name: string }) {
 *   const { t } = useTranslation()
 *   const { data, status, refetch } = useQuery(packageQuery(name))
 *   if (status === 'error') {
 *     return (
 *       <div>
 *         <p role="alert">{t('packages.loadFailed', undefined, { defaultValue: 'Unable to load package.' })}</p>
 *         <button type="button" onClick={() => void refetch()}>
 *           {t('common.retry', undefined, { defaultValue: 'Retry' })}
 *         </button>
 *       </div>
 *     )
 *   }
 *   if (status === 'idle' || status === 'loading') {
 *     return <p role="status">{t('common.loading', undefined, { defaultValue: 'Loading…' })}</p>
 *   }
 *   if (data == null) {
 *     return <p>{t('packages.notFound', undefined, { defaultValue: 'Package not found.' })}</p>
 *   }
 *   return <article><h1>{data.name}</h1><p>{data.description}</p></article>
 * }
 * ```
 *
 * @example
 * A list whose page and filter live in the URL: derive the key from the route and pass
 * `keepPreviousData` with a `principal`, so a page/filter change keeps the rows already on screen
 * until the next page answers. The app's HTTP client sends the session, so the viewer is part of
 * what the answer depends on: key on it and pass the same value as `principal`, so an account
 * switch then drops the previous account's rows at once. Pass `null` while the session is still
 * being restored (`status === 'loading'`; the HTTP client holds the request until then anyway),
 * so restoring a session never swaps a key that already rendered rows.
 *
 * ```tsx
 * import { unwrapList } from '@molecule/app-http'
 * import { useQuery } from '@molecule/app-query-react'
 * import { useAuth, useHttpClient, useListRoute, useTranslation } from '@molecule/app-react'
 * import { Link } from '@molecule/app-react/link'
 *
 * interface Invoice {
 *   id: string
 *   number: string
 * }
 *
 * function InvoiceList() {
 *   const http = useHttpClient()
 *   const { t } = useTranslation()
 *   const { status, user } = useAuth<{ id: string }>()
 *   const list = useListRoute({ pageSize: 20, filters: { status: {} } })
 *   const viewer = user ? String(user.id) : 'anonymous'
 *   const query = useQuery(
 *     status === 'loading' || !list.canLoad
 *       ? null
 *       : {
 *           key: ['invoices', viewer, list.filters, list.page],
 *           principal: viewer,
 *           keepPreviousData: true,
 *           fetch: async (signal: AbortSignal) =>
 *             unwrapList<Invoice>(
 *               await http.get('/api/invoices', {
 *                 signal,
 *                 params: { ...list.filters, limit: list.pageSize, offset: list.offset },
 *               }),
 *             ),
 *         },
 *   )
 *
 *   // Status renders outside the item list (it is not an item), and the empty state
 *   // describes only the key on screen, never a retained previous page.
 *   return (
 *     <section>
 *       {status === 'loading' || query.isFetching ? (
 *         <p role="status">{t('common.loading', undefined, { defaultValue: 'Loading…' })}</p>
 *       ) : null}
 *       {query.status === 'error' ? (
 *         <div role="alert">
 *           <p>{t('invoices.loadFailed', undefined, { defaultValue: 'Unable to load invoices.' })}</p>
 *           <button type="button" onClick={() => void query.refetch()}>
 *             {t('common.retry', undefined, { defaultValue: 'Retry' })}
 *           </button>
 *         </div>
 *       ) : null}
 *       <ul>
 *         {query.data?.map((invoice) => (
 *           <li key={invoice.id}>
 *             <Link to={`/invoices/${invoice.id}`}>{invoice.number}</Link>
 *           </li>
 *         ))}
 *       </ul>
 *       {!query.isPreviousData && query.data?.length === 0 ? (
 *         <p>{t('invoices.empty', undefined, { defaultValue: 'No invoices yet.' })}</p>
 *       ) : null}
 *       <Link to={list.href({ page: list.page + 1 })}>
 *         {t('common.next', undefined, { defaultValue: 'Next page' })}
 *       </Link>
 *     </section>
 *   )
 * }
 * ```
 *
 * @example
 * A mutation or a failed load has to change a page that is ALREADY mounted, and
 * the cache never starts that request by itself: `set()` paints a mutation's own
 * response, `invalidate()` marks what it affects for the next mount, and an
 * explicit `fetch()` retries into the mounted page.
 *
 * ```tsx
 * import { getClient } from '@molecule/app-http'
 * import { getQueryClient } from '@molecule/app-query'
 * import { useTranslation } from '@molecule/app-react'
 *
 * // The key names what the document actually depends on: here the signed-in
 * // principal, the filter and the page. Another principal's feed is a
 * // different document, so an invalidation scoped to this one leaves it alone.
 * const feedKey = (principal: string, filter: string, page: number) =>
 *   ['feed', principal, filter, page] as const
 *
 * const feedOptions = (principal: string, filter: string, page: number) => ({
 *   key: feedKey(principal, filter, page),
 *   fetch: async (signal: AbortSignal) =>
 *     (await getClient().get(`/api/feeds/${filter}`, { signal, params: { page } })).data,
 * })
 *
 * async function setFollowing(principal: string, authorId: string, follow: boolean) {
 *   const client = getQueryClient()
 *   const http = getClient()
 *   const { data: body } = follow
 *     ? await http.post<{ feed: unknown }>(`/api/follows/${authorId}`)
 *     : await http.delete<{ feed: unknown }>(`/api/follows/${authorId}`)
 *   // The response IS the document: paint it now, with no second round trip.
 *   // (If it were only a count or a flag, skip set() and invalidate() instead.)
 *   client.set(feedKey(principal, 'following', 1), body.feed)
 *   // Future reads of every feed this principal owns are stale.
 *   client.invalidate(['feed', principal])
 * }
 *
 * function Retry({ principal }: { principal: string }) {
 *   const { t } = useTranslation()
 *   return (
 *     <button
 *       onClick={() => {
 *         // invalidate() alone would leave the mounted page on its error;
 *         // an explicit fetch retries into it. useQuery shows the outcome.
 *         void getQueryClient()
 *           .fetch(feedOptions(principal, 'following', 1))
 *           // The mounted useQuery observer presents this failure via status/error.
 *           .catch((_error) => {})
 *       }}
 *     >
 *       {t('common.retry', undefined, { defaultValue: 'Retry' })}
 *     </button>
 *   )
 * }
 * ```
 *
 * @example
 * One API resource described once, for every page that reads or changes it.
 * `createQueryResource` returns the list and detail reads as `useQuery` options and the writes
 * as functions that put the server's record into the cache and fetch the lists on screen again,
 * so a page never mirrors a response into `useState`. A flag the API models as a sub-path
 * (`POST /invoices/:id/flag`, `DELETE` to clear it) is `toggle`, which resolves with the saved
 * record and is the `commit` of `useOptimisticValue`.
 *
 * ```tsx
 * import { getClient, unwrapList, unwrapSingle } from '@molecule/app-http'
 * import { createQueryResource, QueryContent, useQuery } from '@molecule/app-query-react'
 * import { useAuth, useOptimisticValue, useTranslation } from '@molecule/app-react'
 *
 * interface Invoice {
 *   id: string
 *   number: string
 *   flagged: boolean
 * }
 *
 * export const invoices = createQueryResource<Invoice>({
 *   name: 'invoices',
 *   path: '/invoices',
 *   http: getClient,
 *   readList: (response) => unwrapList<Invoice>(response),
 *   readOne: (response) => unwrapSingle<Invoice>(response),
 * })
 *
 * function InvoicePage({ id }: { id: string }) {
 *   const { user } = useAuth<{ id: string }>()
 *   const { t } = useTranslation()
 *   const viewer = user ? String(user.id) : 'anonymous'
 *   const query = useQuery(invoices.detail(viewer, id))
 *   return (
 *     <QueryContent
 *       query={query}
 *       getRecordId={(invoice) => invoice.id}
 *       recordKey={viewer}
 *       pending={<p role="status">{t('common.loading', undefined, { defaultValue: 'Loading…' })}</p>}
 *       missing={<p role="alert">{t('invoice.missing', undefined, { defaultValue: 'Invoice not found.' })}</p>}
 *       error={() => <p role="alert">{t('invoice.failed', undefined, { defaultValue: 'Unable to load invoice.' })}</p>}
 *     >
 *       {(invoice, id) => <FlagButton id={id} invoice={invoice} viewer={viewer} />}
 *     </QueryContent>
 *   )
 * }
 *
 * function FlagButton({ id, invoice, viewer }: { id: string; invoice: Invoice; viewer: string }) {
 *   const { t } = useTranslation()
 *   const flag = useOptimisticValue({
 *     value: invoice.flagged,
 *     commit: async (on) => (await invoices.toggle(viewer, id, 'flag', on)).flagged,
 *   })
 *   return (
 *     <button type="button" aria-pressed={flag.value} onClick={() => flag.update((on) => !on)}>
 *       {flag.value
 *         ? t('invoice.unflag', undefined, { defaultValue: 'Unflag' })
 *         : t('invoice.flag', undefined, { defaultValue: 'Flag' })} {invoice.number}
 *     </button>
 *   )
 * }
 * ```
 *
 * @example
 * A pager needs the whole response, including its total. Keep that read on the same resource
 * as its mutations, including alternate list paths; a separate hand-written `QueryOptions`
 * is outside the resource's refresh tracking.
 *
 * ```typescript
 * import { getClient } from '@molecule/app-http'
 * import { createQueryResource } from '@molecule/app-query-react'
 *
 * interface TicketPage { tickets: { id: string; subject: string }[]; total: number }
 * const tickets = createQueryResource<TicketPage['tickets'][number]>({
 *   name: 'tickets', path: '/tickets', http: getClient,
 *   readOne: (response) => response.data as TicketPage['tickets'][number],
 * })
 * const page = tickets.listPage('agent-1', { limit: 10, offset: 20 },
 *   (response) => response.data as TicketPage)
 * // useQuery(page) observes both rows and total. tickets.create/update/remove/toggle
 * // and tickets.refresh('agent-1') refresh this page too.
 * // A second list can use tickets.listPage(viewer, params, readPage, '/tickets/open').
 * // Use one canonical page reader per path; list() still returns only its own rows.
 * // For immediate deletion from an opaque page, add a fifth argument:
 * // (page, id) => {
 * //   const rows = page.tickets.filter((row) => String(row.id) !== id)
 * //   return { ...page, tickets: rows, total: page.total - (page.tickets.length - rows.length) }
 * // }
 * ```
 * A resource mutation also waits out a pre-mutation list request before fetching again;
 * joining that older in-flight read alone would leave the new record absent.
 * Successful deletion removes a row immediately, including one just created through the
 * resource. Stale reads cannot restore acknowledged deletions for that viewer; an explicit
 * successful create can recreate the identity. Opaque listPage envelopes need their own
 * removeFromPage adapter; no row or total property is guessed.
 *
 * @remarks
 * - **`useQuery` reads the cache synchronously on the first render.** A
 *   document prefetched from a hovered link, or seeded with `client.set()`
 *   from a server-rendered JSON island, renders at once: no spinner, no
 *   layout shift. Render loading from `status === 'idle' || status === 'loading'`;
 *   `undefined` data can also accompany a completed error. A completed `null`
 *   response is missing, not pending. The detail example treats only HTTP 404
 *   or a successful null response as missing; other errors stay load failures.
 *   The app's bonded HTTP client rejects non-2xx responses. Native `fetch`
 *   resolves them, so a custom fetcher must check `response.ok` before JSON.
 * - **Mount a detail region and its actions only after its initial document arrives.**
 *   A visible container is not a loaded document: a caller may wait for that container and
 *   read its text once, or click its button, while `data` is still undefined. Put the loading
 *   message outside the detail region, as in `PackagePage` above. Keep record-dependent
 *   controls absent or natively disabled until the record exists; returning early inside
 *   an enabled click handler loses that click. `client.set()` protects a cache mutation
 *   from an older read, but cannot recover a click whose handler never sent the mutation.
 * - **The key is the identity.** Building `options` inline is fine; the
 *   hook resubscribes only when the key's value changes, not when the
 *   `fetch` closure does.
 * - **A key change normally resets to the new key's state.** For a list's own
 *   page/filter/view change, opt into `keepPreviousData` with a `principal`;
 *   `isPreviousData` tells you the rows on screen belong to the key you just
 *   left. A completed response (including an empty list) replaces them, and a
 *   changed principal drops them, so an account switch never shows the previous
 *   account's rows. Do not emulate this with a local `useState` mirror of the
 *   query data: that mirror is what serves stale rows under a new page, or
 *   blanks the list on a re-render.
 * - **The key names the viewer whenever the answer can depend on it.** The
 *   app's HTTP client sends the session, so the server may filter or
 *   personalize even a list that guests can see (a `favorited` or `following`
 *   flag), and the cache serves a key's document to whoever observes it,
 *   across sign-in and sign-out. Key such a list on the viewer
 *   (`user ? String(user.id) : 'anonymous'`), pass the same value as
 *   `principal`, and pass `null` while the session is still being restored
 *   (`status === 'loading'`; the HTTP client holds the request until then
 *   anyway), so restoring a session never swaps a key that already rendered
 *   rows. A viewer-free key with `principal: 'public'` is only for an endpoint
 *   that answers every viewer the same. A protected `useListRoute` view also
 *   passes `null` while `canLoad` is false.
 * - **Render loading, empty and error status outside the item list**, and never
 *   give a placeholder the item's own class or element shape: a list read by
 *   the item class (or by `:first-child`) must contain only real items. An
 *   empty array is a loaded empty state, not a missing response; render it
 *   only when `isPreviousData` is not set, because a retained document belongs
 *   to the key you just left.
 * - `intentPrefetchProps` spreads three handlers onto a link. It is a plain
 *   function (not a hook), so it works inside `.map()` too.
 * - Prefetching respects the browser's data-saver setting and skips 2G
 *   connections (`shouldPrefetch()` in the core): do not bypass that for
 *   "important" links; the person can still click.
 * - **Refresh a mounted document with `query.refetch()`.** It fetches even a fresh cache
 *   entry and updates every observer of that key. After a mutation whose response is not the
 *   whole document, `await query.refetch()` reloads the displayed list. It resolves with the
 *   resulting state (including `status: 'error'` on failure); a disabled query stays idle.
 *   Prefer `client.set(key, response)` when the mutation already returned the whole document.
 * - Errors are not thrown from the hook; read `status === 'error'` and
 *   `error`. `client.invalidate()` does NOT refetch a mounted page: it only
 *   marks documents stale, so the page keeps its error (or its old document)
 *   until the app retries with `client.fetch(options)` or the page subscribes
 *   again (a key change or a re-mount).
 * - After a mutation, `client.set(key, response)` paints the server's own
 *   answer at once and supersedes an older fetch already in flight for that
 *   key, so its response cannot undo the mutation. An existing `fetch()` caller
 *   still settles independently of the cache write; read `client.get(key)` for the newest document.
 *   `client.invalidate(prefix)` marks the affected reads stale for their next
 *   mount. Which key and which scope is the app's decision: the cache does not
 *   infer it from auth or form state.
 *
 * Render resource-dependent lists and controls through {@link QueryContent}. Its child function
 * receives only loaded, non-null data; loading and error content never mount item actions.
 * It renders cached content during refresh and treats an empty list, false and zero as data.
 * Put the list, or the record's own container (its card, header or profile block), inside the
 * child and every status line (loading, error, `isFetching` refresh) beside it, never inside it:
 * a reader that finds the container and reads its paragraph must read the record, not "Loading…".
 *
 * ```tsx
 * <QueryContent
 *   query={query}
 *   pending={<p role="status">{loadingLabel}</p>}
 *   missing={<p>{missingLabel}</p>}
 *   error={(err) => <LoadErrorBanner message={err.message} onRetry={query.refetch} />}
 *   empty={{ when: (rows) => rows.length === 0, render: () => <p>{emptyLabel}</p> }}
 * >
 *   {(record) => <RecordActions record={record} />}
 * </QueryContent>
 * ```
 *
 * The 1-argument `error={(err) => <LoadErrorBanner message={err.message} onRetry={query.refetch} />}`
 * pattern is portable across both current and upgraded minor versions. `error` also receives an
 * optional second `retry` argument (`(err, retry) => <LoadErrorBanner message={err.message} onRetry={retry} />`)
 * bound to `query.refetch` whenever `query.refetch` is present (omitted when absent).
 *
 * Keep every resource identity in the query key. A boundary cannot correct a query that supplies
 * another record's cached data. For a list, map real rows inside the child; never style a status
 * placeholder as a row. QueryContent is headless and owns no translations or styling.
 * For record actions, pass `getRecordId={(record) => record.id}` and use the second child
 * argument as the mutation target. The action branch mounts only for a current document with
 * an ID. Use `recordKey={viewer}` when the same ID can appear under different accounts.
 *
 * For a collection, `QueryContent` also accepts one `empty` branch:
 * `{ when: page => page.rows.length === 0, render: page => selectedEmptyState }`.
 * It is exclusive with loaded children, so a selected view chooses its message and
 * recovery action once rather than rendering a general empty message beside it.
 * `when` receives a loaded document; empty arrays remain data when this prop is omitted.
 * The render value uses this framework's existing children function, snippet or template.
 *
 * @module
 */

export * from './list-query.js'
export * from './query-content.js'
export * from './resource.js'
export * from './types.js'
export * from './usePrefetch.js'
export * from './useQuery.js'
