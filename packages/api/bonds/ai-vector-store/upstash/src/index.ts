/**
 * Upstash Vector provider for molecule.dev.
 *
 * Maps molecule collections to namespaces of one serverless Upstash Vector
 * index, providing similarity search, metadata filtering, fetch, delete and
 * batched upsert over the REST API (global `fetch`, zero runtime SDKs).
 *
 * @example
 * ```typescript
 * import { requireProvider, setProvider } from '@molecule/api-ai-vector-store'
 * import { provider } from '@molecule/api-ai-vector-store-upstash'
 *
 * // At startup — lazy: UPSTASH_VECTOR_REST_URL / _TOKEN are read on each request.
 * // Or pass explicit config: setProvider(createProvider({ url, token }))
 * setProvider(provider)
 *
 * const store = requireProvider()
 * // `dimension` must equal the index's dimension (chosen when it was created).
 * await store.createCollection({ name: 'docs', dimension: 1536 })
 *
 * const embedding: number[] = new Array<number>(1536).fill(0.01)
 * await store.upsert({
 *   collection: 'docs',
 *   records: [{ id: 'a', embedding, content: 'PTO policy', metadata: { userId: 'u1' } }],
 * })
 * const hits = await store.query({
 *   collection: 'docs',
 *   embedding,
 *   topK: 5,
 *   filter: [{ field: 'userId', operator: 'eq', value: 'u1' }],
 * })
 * console.log(hits.map((hit) => [hit.record.id, hit.score]))
 * ```
 *
 * @remarks
 * - Config: `UPSTASH_VECTOR_REST_URL` and `UPSTASH_VECTOR_REST_TOKEN` (both required,
 *   SERVER-side only; Upstash Console → Vector → your index → Connect). Use the
 *   read-write token — the read-only one fails every upsert/delete. A missing value throws
 *   `configNotConfiguredError` (a clean 503) on first use, never at import time. There is no
 *   shared API host: the REST URL is per index, so it doubles as the base-URL override.
 * - **The index fixes dimension and metric for EVERY collection.** One index = one embedding
 *   model. `createCollection` makes no remote call beyond `GET /info`: it throws when
 *   `dimension` (or an explicitly passed `metric`) differs from the index's, so a model
 *   mismatch fails at startup instead of corrupting search. To mix models, create one index
 *   per model and one provider per index (`createProvider({ url, token })`).
 * - **Collections are namespaces created on first upsert** (prefix `mol-` by default, set
 *   `namespacePrefix: ''` to reuse existing bare namespaces). A created-but-never-written
 *   collection appears in `listCollections()` only in the process that created it; querying it
 *   returns no matches.
 * - Create a DENSE index. Its scores are Upstash's normalized 0–1 similarity (higher = closer)
 *   for cosine, euclidean and dot-product alike, so `minScore` works the same as with other
 *   bonds; a HYBRID index returns unbounded scores that break `minScore`, and a SPARSE-only
 *   index is refused by `createCollection`. Highly
 *   selective filters can return fewer than `topK` results (Upstash post-filters once its
 *   filter budget is spent).
 * - Filters compile to Upstash's SQL-like filter string (`userId = 'u1' AND year >= 2020`).
 *   Fields must match `[a-zA-Z_][a-zA-Z_0-9.[\]#-]*` (`a.b` nests, `a[0]` indexes arrays);
 *   string values containing a backslash or BOTH `'` and `"` are refused with a `TypeError`
 *   (the syntax has no escapes) instead of being interpolated into a tenant filter.
 * - `content` is stored in Upstash's `data` field (max 1 MB per vector); `metadata` max 48 KB
 *   per vector. Upserts are sent in batches of 100 vectors.
 * - Vendor failures throw `UpstashVectorApiError` (`status`, `code`, `body`) after
 *   `trackBondFailure` — deliberately untagged, so the API answers 500, not Upstash's status.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './client.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
