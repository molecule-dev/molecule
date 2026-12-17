/**
 * Qdrant vector store provider for molecule.dev — self-hosted Qdrant or Qdrant
 * Cloud over its REST API with the global `fetch` (no SDK, zero external
 * dependencies). SERVER-ONLY.
 *
 * Config is read on every call, never at import: `QDRANT_URL` (the cluster's
 * REST endpoint WITH its port, e.g. `https://xyz.eu-central.aws.cloud.qdrant.io:6333`;
 * defaults to `http://localhost:6333`) and `QDRANT_API_KEY` (optional for a
 * local Qdrant, REQUIRED for Qdrant Cloud — a `*.cloud.qdrant.io` URL without it
 * throws a 503 `config.notConfigured` error naming the key). Record ids can be
 * any string: each is stored under a deterministic UUID point id and returned
 * unchanged by `query` and `fetch`.
 *
 * @example
 * ```typescript
 * import { requireProvider, setProvider } from '@molecule/api-ai-vector-store'
 * import { provider } from '@molecule/api-ai-vector-store-qdrant'
 *
 * // At startup. Or pass explicit config: setProvider(createProvider({ url, apiKey }))
 * setProvider(provider)
 *
 * const store = requireProvider()
 * // Idempotent — safe on every boot; a different dimension for an existing name throws.
 * await store.createCollection({ name: 'docs', dimension: 3, metric: 'cosine' })
 * await store.upsert({
 *   collection: 'docs',
 *   records: [
 *     { id: 'doc-1', embedding: [0.1, 0.2, 0.3], content: 'PTO policy', metadata: { userId: 'u1' } },
 *   ],
 * })
 * const hits = await store.query({
 *   collection: 'docs',
 *   embedding: [0.1, 0.2, 0.3],
 *   topK: 5,
 *   filter: [{ field: 'userId', operator: 'eq', value: 'u1' }],
 * })
 * console.log(hits[0]?.record.id, hits[0]?.score)
 * ```
 *
 * @remarks
 * - **Needs Qdrant 1.10+** — `query` uses the Query API (`POST /collections/{name}/points/query`).
 * - **Ids:** Qdrant accepts only UUID or integer point ids, so each record id is
 *   stored under `toQdrantPointId(id)` (UUIDv5) with the original in the payload key
 *   `_mol_id`; `content` goes in `_mol_content`. Both keys are reserved — metadata
 *   keys with those names are overwritten. Use `toQdrantPointId` to find a record in
 *   the Qdrant dashboard.
 * - **Cosine collections store unit-length vectors:** Qdrant normalizes vectors on
 *   write, so `fetch`/`query` return the normalized embedding, not the exact array
 *   you upserted. Scores: cosine similarity and dot product are returned as-is
 *   (cosine is -1..1); Euclid distance becomes `1 / (1 + distance)`.
 * - **`createCollection`** makes one unnamed vector per point. An existing collection
 *   with the same dimension keeps its own metric; collections with NAMED vectors
 *   (created by other tools) are refused with an explicit error.
 * - **Filters** follow the in-memory bond: a record without the filtered field never
 *   matches (`ne` included), and an empty `in` list matches nothing. A dotted field
 *   (`a.b`) is a nested payload path in Qdrant. On large collections create a payload
 *   index for the tenant field (`PUT /collections/{name}/index` with
 *   `{ "field_name": "userId", "field_schema": "keyword" }`) — Qdrant Cloud strict mode
 *   can refuse filters on unindexed fields.
 * - `collectionPrefix` (default `''`) namespaces collections on a shared cluster;
 *   `listCollections()` then returns only prefixed ones, prefix stripped.
 * - **Errors:** a non-2xx response throws `QdrantApiError` (`status`, `code`, `body`),
 *   an unreachable server or the 30 s timeout (`timeoutMs`) throws
 *   `QdrantConnectionError`. Neither is tagged with `statusCode`, so the API answers
 *   500. Every failure emits `bond.failure` telemetry first.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './errors.js'
export * from './point-id.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
