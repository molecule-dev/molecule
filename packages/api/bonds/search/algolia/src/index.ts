/**
 * Algolia search provider for molecule.dev.
 *
 * Implements the `SearchProvider` interface on Algolia's Search REST API with
 * the runtime's global `fetch` (no SDK, no dependencies): full-text search,
 * filters, facets, sorting, highlights, bulk indexing and autocomplete
 * suggestions. Set `ALGOLIA_APP_ID` and `ALGOLIA_API_KEY`.
 *
 * Two things Algolia needs declared up front, both in the `createIndex()`
 * schema: a field you sort by must be in `sortableFields`, and a string or
 * boolean field you filter or facet by must be in `filterableFields`.
 *
 * @example
 * ```typescript
 * import { createIndex, index, search, setProvider } from '@molecule/api-search'
 * import { provider } from '@molecule/api-search-algolia'
 *
 * setProvider(provider)
 *
 * await createIndex('products', {
 *   fields: { name: 'text', category: 'keyword', price: 'number' },
 *   searchableFields: ['name'],
 *   filterableFields: ['category'],
 *   sortableFields: ['price'],
 * })
 * await index('products', 'p1', { name: 'Widget', category: 'tools', price: 9.99 })
 *
 * const results = await search('products', {
 *   text: 'widget',
 *   filters: { category: 'tools' },
 *   sort: [{ field: 'price', direction: 'asc' }],
 * })
 * ```
 *
 * @remarks
 * Provider-specific behavior to know before debugging:
 *
 * - **Configuration is lazy and env-driven.** `ALGOLIA_APP_ID`,
 *   `ALGOLIA_API_KEY` and the optional `ALGOLIA_BASE_URL` are read on EACH call,
 *   never at import time, so a secret resolved into `process.env` after import
 *   is honored. A missing ID or key throws a tagged config-missing error (clean
 *   503 / `config.notConfigured`) that names the variable. The key needs the
 *   `search`, `addObject`, `deleteObject`, `deleteIndex`, `settings` and
 *   `editSettings` ACLs (the Admin API key has them all). It is a server
 *   secret: never send it to a browser.
 * - **Hosts.** Reads go to `https://<application ID>-dsn.algolia.net` and writes
 *   to `https://<application ID>.algolia.net`. `ALGOLIA_BASE_URL` (or the
 *   `baseUrl` option) sends both to one origin, for a proxy or a test server.
 *   A failed request is not retried on Algolia's fallback hosts.
 * - **Writes wait for Algolia.** Algolia applies writes asynchronously, so
 *   `index()`, `bulkIndex()`, `delete()`, `createIndex()` and `deleteIndex()`
 *   resolve only once the write is searchable (they poll the write's task).
 *   Waiting stops with an error after `taskTimeoutMs` (default 30 s), which
 *   means "still processing", not "failed". Pass `waitForTasks: false` to
 *   `createProvider()` to resolve as soon as Algolia has queued the write.
 * - **Sorting uses replica indices.** Algolia cannot sort at query time. For
 *   each field in `sortableFields`, `createIndex('products', schema)` creates
 *   the replicas `products_<field>_asc` and `products_<field>_desc`, and a
 *   `search()` with `sort` queries the matching one. Sorting by a field that
 *   has no replica throws an error that names the missing replica. A sort on
 *   two or more fields needs a replica you create yourself, named
 *   `products_<field>_<direction>_<field>_<direction>`. Sort on numbers (store
 *   dates as Unix timestamps). Each replica holds a copy of the records, which
 *   counts toward your Algolia plan. `deleteIndex()` deletes an index's
 *   replicas with it. To use replicas that already exist under other names,
 *   pass `sortReplica` to `createProvider()`.
 * - **Filters are exact matches.** A string or boolean filter needs its field
 *   in `filterableFields` (Algolia's `attributesForFaceting`), or it matches
 *   nothing. A number filter works on any numeric field. Any other value
 *   (`null`, `undefined`, an array, an object) throws a `TypeError` instead of
 *   being skipped, so a missing value can never widen a search. `facets` also
 *   needs the field in `filterableFields`, and Algolia returns at most 100
 *   values per facet unless the index says otherwise.
 * - **Only the first 1,000 hits of a query can be paged through** (Algolia's
 *   `paginationLimitedTo` index setting). A page past that limit is an
 *   `AlgoliaApiError` with status 400. `SearchResult.total` is Algolia's
 *   `nbHits`, which can be an estimate on large result sets.
 * - **`SearchHit.score` is derived from rank.** Algolia returns hits in ranked
 *   order with no relevance score, so the first hit of the result set scores 1,
 *   the next 1/2, then 1/3, and so on. Use it to order hits, not to judge how
 *   well one matched.
 * - **`SearchHit.id` is Algolia's `objectID`**, and `document` never contains
 *   `objectID`. A document's own `id` field is stored and returned unchanged.
 * - **Highlights are keyed by field** (a dotted path such as `author.name` for
 *   a nested field; one snippet per matching item of an array field). The text
 *   is HTML-escaped and each match is wrapped in `<em>`.
 * - **Empty search text matches ALL documents**, per the core
 *   `SearchQuery.text` browse-mode contract.
 * - **`suggest()`** completes the last word of the query as a prefix and
 *   returns, for each hit, the text of the field the query matched, with a
 *   `highlighted` version. `fields` limits the search to those fields only
 *   when the index was created with `searchableFields`; `fuzzy` turns Algolia's
 *   typo tolerance on or off.
 * - **API errors surface as `AlgoliaApiError`** carrying `status` (HTTP) and
 *   the parsed `body`. They are deliberately NOT tagged with `statusCode` /
 *   `errorKey`, so the API middleware returns its generic 500 instead of
 *   echoing Algolia's status to the caller. `bulkIndex()` sends batches of
 *   1,000 and reports a rejected batch in its result (every document of that
 *   batch fails together) instead of throwing.
 * - **Algolia has no schema.** `createIndex()` sends only what Algolia can be
 *   told: searchable fields, filterable fields and sort replicas. The types in
 *   `schema.fields` are not sent, and Algolia creates an index on its first
 *   settings update or record.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './transport.js'
export * from './types.js'
