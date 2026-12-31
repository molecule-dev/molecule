/**
 * Client-side query cache types for molecule.dev.
 *
 * The contract every query bond implements: a cache of documents keyed by
 * structured keys, filled by the app's own `fetch` functions, readable
 * synchronously, warmable ahead of a navigation, and observable.
 *
 * @module
 */

/**
 * A query key: an array of parts, compared by value (`['package', 'api-auth']`
 * equals another `['package', 'api-auth']`; an object part equals another with
 * the same entries). A key PREFIXES every longer key that starts with its
 * parts, which is what {@link QueryClient.invalidate} uses.
 */
export type QueryKey = readonly unknown[]

/**
 * How one document is fetched and how long it stays fresh.
 */
export type QueryOptions<T> = {
  /** What identifies the document. */
  key: QueryKey

  /**
   * Loads the document. The signal aborts when nobody wants the result any more: the last
   * observer unsubscribed (the page unmounted or switched key) and no `fetch()` caller still
   * awaits it, or the client was cleared. A bond must honour it — never ignore the signal in an
   * `options.fetch` the app supplies, or the request keeps running for a page that is gone.
   */
  fetch: (signal: AbortSignal) => Promise<T>

  /**
   * Pure, idempotent projection applied to fetched and explicitly set documents before
   * observers receive them. A key has one data contract: use the same projection for
   * every observer of that key. The bond remembers it until the cache entry is collected.
   * Resource row lists use this to keep one record per URL identity, including when a
   * caller inserts a mutation response which the resource has already refreshed.
   * Ordinary queries without a projection preserve their data, including duplicates.
   *
   * Declared as a method so options stay covariant in `T`: a `QueryOptions<A>` is still a
   * `QueryOptions<A | B>`, as `fetch` alone makes it. The bond only ever passes it the
   * documents of its own key.
   */
  normalizeData?(data: T): T

  /** How long a cached document is fresh (no refetch). Defaults to the client's, then 5 minutes. */
  staleMs?: number

  /** TanStack Query's name for {@link QueryOptions.staleMs}; `staleMs` wins when both are set. */
  staleTime?: number

  /** How long an unused document stays in memory. Defaults to the client's, then 30 minutes. */
  gcMs?: number

  /** TanStack Query's name for {@link QueryOptions.gcMs}; `gcMs` wins when both are set. */
  gcTime?: number

  /**
   * Whether an observer hook should subscribe and fetch this query (TanStack Query's option;
   * defaults to `true`). Passing `enabled: false` behaves identically to passing `null` to
   * `useQuery`: no subscription, no fetch, and `status: 'idle'`.
   */
  enabled?: boolean

  /**
   * Whose answer the document is: the viewer the request is made for, as a stable id — the
   * signed-in principal's `String(user.id)`, or `'anonymous'` while signed out — whenever the
   * server can filter or personalize the response by the session the app's HTTP client sends;
   * `'public'` only for an endpoint that answers every viewer the same. Put the same value in the
   * key: the cache serves a key's document to whoever observes it, so a viewer-dependent key must
   * name the viewer. Required with `keepPreviousData` — it lets an observer keep one key's
   * document on screen while the next key loads and drop it the moment the principal changes, so
   * a principal switch never carries the previous principal's document into the next key.
   */
  principal?: string

  /**
   * Observers may keep showing the document of the PREVIOUS key while a changed key loads, so a
   * page, filter or view change does not blank an already-rendered list. The previous document is
   * used only while the new key has no answer of its own: a completed response (including an empty
   * list) or a failure shows the new key's state, and a changed `principal` drops it at once.
   * Requires {@link principal}. Do not use it to carry one resource's document into another
   * resource; a different screen is a different component (and a different hook instance).
   *
   * TypeScript requires `principal` whenever this can be `true`, including a dynamic boolean.
   * Applies to observers (`useQuery` in `@molecule/app-query-react`); the cache itself never
   * returns another key's document. Defaults to `false`.
   */
  keepPreviousData?: boolean
} & ({ keepPreviousData?: false } | { principal: string })

/** Where a document stands. */
export type QueryStatus = 'idle' | 'loading' | 'success' | 'error'

/**
 * One document's state, as observers see it.
 */
export interface QueryState<T> {
  /** The document, when it has ever been loaded or set. */
  data: T | undefined

  /** `idle` before anything happened, `loading` with nothing cached yet, then `success` or `error`. */
  status: QueryStatus

  /**
   * The last fetch's error, when `status` is `error`. A `fetch` that rejects with something other
   * than an `Error` is reported as an `Error` whose `cause` is that value, so `error.message` is
   * always readable.
   */
  error: Error | undefined

  /**
   * `true` during the initial load when no document is available yet (`status === 'loading'`
   * without cached or retained previous data). Distinct from `isFetching`, which is also `true`
   * during background refreshes. Optional on the provider contract for compatibility with custom
   * providers; built-in bonds always populate it and framework `useQuery` adapters always expose
   * a non-optional boolean.
   */
  isLoading?: boolean

  /** A fetch is in flight (also while stale data is shown). */
  isFetching: boolean

  /** When `data` was last written, in milliseconds since the epoch. */
  updatedAt: number | undefined

  /**
   * `true` while `data` is the previous key's document, retained by
   * {@link QueryOptions.keepPreviousData} for the same `principal`. It is never set for data
   * that belongs to another principal, and it clears as soon as the observed key answers or
   * fails. An empty state describes the key on screen: do not render one while this is set.
   */
  isPreviousData?: boolean
}

/**
 * The cache. One per app (see `getQueryClient`), shared by every page.
 */
export interface QueryClient {
  /**
   * The cached document, synchronously, whether fresh or stale. Never fetches.
   *
   * @param key - The document's key.
   * @returns The document, or `undefined` when nothing is cached.
   */
  get<T>(key: QueryKey): T | undefined

  /**
   * The document's full state, synchronously.
   *
   * @param key - The document's key.
   * @returns The state; `idle` with no data for an unknown key.
   */
  getState<T>(key: QueryKey): QueryState<T>

  /**
   * The document: resolved at once when cached and fresh, shared with a
   * fetch already in flight, otherwise fetched and cached. Rejects when the
   * fetch fails; a failure is never cached, so the next call tries again.
   *
   * @param options - Key, fetch, freshness.
   * @returns The document.
   */
  fetch<T>(options: QueryOptions<T>): Promise<T>

  /**
   * Warms the cache for a document likely to be needed next. Never throws
   * and never rejects; does nothing when the document is cached and fresh
   * or already being fetched.
   *
   * @param options - Key, fetch, freshness.
   */
  prefetch<T>(options: QueryOptions<T>): void

  /**
   * Seeds the cache, for example from a JSON island the server rendered, or
   * with the server's own answer to a mutation.
   *
   * Subscribed observers receive the document at once, and the next `fetch`
   * or `subscribe` treats it as fresh (no refetch) until it goes stale.
   *
   * `set` supersedes a fetch already in flight for this exact key: that fetch cannot later
   * overwrite this document or its state, and `isFetching` becomes false. A `fetch()` promise
   * already returned still settles independently of this write; read {@link get} when the
   * newest cached document is needed.
   *
   * @param key - The document's key.
   * @param data - The document.
   */
  set<T>(key: QueryKey, data: T): void

  /**
   * Marks the document, and every document whose key starts with this key,
   * as stale: the next `fetch` or `subscribe` refetches it.
   *
   * An observer that is already subscribed keeps what it has — the cached
   * document, or the error — and is NOT refetched. To retry into a mounted
   * page, call {@link fetch} with the same options, or subscribe again (a
   * key change or a re-mount). {@link set} shows a mutation's own response
   * without a round trip.
   *
   * @param key - A key or a key prefix.
   */
  invalidate(key: QueryKey): void

  /**
   * Observes a document: emits its state now and on every change, starting
   * a fetch when the document is absent or stale.
   *
   * @param options - Key, fetch, freshness.
   * @param listener - Called with each state.
   * @returns Stops observing.
   */
  subscribe<T>(options: QueryOptions<T>, listener: (state: QueryState<T>) => void): () => void

  /** Drops every document and every in-flight fetch. */
  clear(): void
}

/**
 * Defaults a client applies to every query that does not say otherwise.
 */
export interface QueryClientConfig {
  /** Default freshness. Defaults to 5 minutes. */
  staleMs?: number

  /** TanStack Query's name for {@link QueryClientConfig.staleMs}; `staleMs` wins when both are set. */
  staleTime?: number

  /** Default time an unused document stays in memory. Defaults to 30 minutes. */
  gcMs?: number

  /** TanStack Query's name for {@link QueryClientConfig.gcMs}; `gcMs` wins when both are set. */
  gcTime?: number
}

/**
 * Query provider interface. All query bonds implement this.
 */
export interface QueryProvider {
  /** Provider name identifier (e.g. `'tanstack'`, `'memory'`). */
  readonly name: string

  /**
   * Creates a cache.
   *
   * @param config - Defaults for every query.
   * @returns A client.
   */
  createClient(config?: QueryClientConfig): QueryClient
}
