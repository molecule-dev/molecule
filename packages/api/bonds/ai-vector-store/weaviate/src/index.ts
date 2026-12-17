/**
 * Weaviate vector store provider for molecule.dev — self-hosted Weaviate or
 * Weaviate Cloud over its REST and GraphQL APIs with the global `fetch` (no
 * client library, zero external dependencies). SERVER-ONLY.
 *
 * Config is read on every call, never at import: `WEAVIATE_URL` (the cluster's
 * base URL WITH `https://`, e.g. `https://abc123.c0.europe-west3.gcp.weaviate.cloud`;
 * defaults to `http://localhost:8080`; `WEAVIATE_BASE_URL` is also honored) and
 * `WEAVIATE_API_KEY` (optional for a local Weaviate, REQUIRED for Weaviate Cloud —
 * a `*.weaviate.cloud` / `*.weaviate.network` URL without it throws a 503
 * `config.notConfigured` error naming the key). Collection names and record ids
 * can be any string: each collection is stored as a `Mol_`-prefixed Weaviate class
 * and each id under a deterministic UUID, and `listCollections`, `query` and
 * `fetch` return the original names and ids unchanged. Call `createCollection`
 * before the first `upsert` — `upsert` and `query` throw for a collection that
 * was never created.
 *
 * @example
 * ```typescript
 * import { requireProvider, setProvider } from '@molecule/api-ai-vector-store'
 * import { provider } from '@molecule/api-ai-vector-store-weaviate'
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
 * - **Needs Weaviate 1.19+** and an API key allowed to change the schema (Weaviate Cloud:
 *   an Admin key): `createCollection` creates a class, and `upsert` adds one property per
 *   new metadata key.
 * - **Names and ids:** collection `docs` is class `Mol_docs` (`my-docs` → `Mol_my_2ddocs`;
 *   see `toWeaviateClassName`, `classPrefix` to change `Mol_`), and record id `doc-1` is
 *   object `toWeaviateObjectId('doc-1')` (UUIDv5). Use these helpers to find data in the
 *   Weaviate console. `listCollections()` ignores classes without the prefix.
 * - **Metadata** is stored whole as JSON (`_mol_metadata`), so any value round-trips; each
 *   top-level string/number/boolean value is ALSO a filterable property (`_mol_s_<key>`,
 *   `_mol_n_<key>`, `_mol_b_<key>`, exact-match `field` tokenization). Only those can be
 *   filtered — nested objects and arrays cannot. Filters follow the in-memory bond: a record
 *   without the field never matches (`ne` included), `1` never equals `'1'`, and an empty `in`
 *   matches nothing. Top-level metadata numbers must be finite.
 * - **Scores** use the in-memory bond's scale: cosine `(cos + 1) / 2` (0–1), inner product the
 *   raw dot product, euclidean `1 / (1 + distance)`. For cosine collections Weaviate stores
 *   unit-length vectors, so `fetch`/`query` return the normalized embedding.
 * - **`createCollection`** records the dimension in the class description and checks it on
 *   every `upsert`; an existing class keeps its own distance metric. Classes created by
 *   other tools (no recorded dimension) are accepted as they are.
 * - **Errors:** a non-2xx response, a GraphQL `errors` list or a rejected batch object throws
 *   `WeaviateApiError` (`status`, `code` — e.g. `unauthorized`, `graphql_error`,
 *   `batch_error` — and `body.messages`); an unreachable server, a redirect or the 30 s
 *   timeout (`timeoutMs`) throws `WeaviateConnectionError`. Neither is tagged with
 *   `statusCode`, so the API answers 500. Every failure emits `bond.failure` telemetry first.
 *   A batch failure can leave earlier batches of the same `upsert` written; re-run it.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './errors.js'
export * from './names.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
