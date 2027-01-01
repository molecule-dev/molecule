/**
 * `@molecule/api-ai-rag-qa`: RAG (retrieval-augmented generation) Q&A
 * pipeline. Chunk source documents, embed them, store in the vector
 * bond, then answer questions grounded in retrieved sources.
 *
 * Composes `@molecule/api-ai`, `@molecule/api-ai-embeddings`,
 * and `@molecule/api-ai-vector-store` bonds across any provider mix
 * (Anthropic + OpenAI embeddings + pgvector, etc.).
 *
 * @example
 * ```ts
 * import { indexDocument, answerQuestion } from '@molecule/api-ai-rag-qa'
 *
 * await indexDocument({
 *   collection: 'docs',
 *   documentId: 'getting-started',
 *   text: longMarkdown,
 *   metadata: { source: 'README.md' },
 * })
 *
 * const { answer, sources } = await answerQuestion({
 *   collection: 'docs',
 *   question: 'How do I configure auth?',
 * })
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Owner-scoped document IDs and retrieval filters:** use one shared collection per
 *   domain, prefix `documentId` with the authenticated owner (`${userId}:${docId}`), tag
 *   each chunk with `metadata: { user_id: userId }`, and pass `filter: [{ field: 'user_id',
 *   operator: 'eq', value: userId }]` on EVERY `retrieve()` and `answerQuestion()` call.
 * - **Serialize replacements and delete obsolete chunks when documents shrink:**
 *   `indexDocument()` upserts `${documentId}::<i>` without removing trailing chunks when
 *   text shrinks. Serialize `deleteDocument()` + `indexDocument()` (and standalone
 *   `deleteDocument()`) per document ID so concurrent writes never interleave stale chunks.
 * - **Bound indexing work and embedding consistency:** cap input size, rate-limit per user,
 *   and pass explicit `maxChunks` to `deleteDocument()` (default `1000`) for large docs.
 *   Re-index after changing embeddings model/dimensions; zero retrieval hits return
 *   `"I don't know based on the provided sources."` with `sources: []` (no LLM call).
 * - **Dual bond wiring:** `@molecule/api-ai-embeddings` and `@molecule/api-ai-vector-store`
 *   each keep their own singleton (`setProvider(...)` on each core; generic `bond()` is not
 *   seen); `@molecule/api-ai` reads from the shared bond registry.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './chunker.js'
export * from './pipeline.js'
export * from './types.js'
