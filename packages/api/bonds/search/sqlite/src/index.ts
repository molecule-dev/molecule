/**
 * SQLite FTS5 full-text search through the bonded SQLite database pool.
 *
 * @example
 * ```typescript
 * import { createIndex, index, search, setProvider } from '@molecule/api-search'
 * import { provider } from '@molecule/api-search-sqlite'
 *
 * // After bonding a SQLite database pool:
 * setProvider(provider)
 * await createIndex('articles', { fields: { title: 'text' }, searchableFields: ['title'] })
 * await index('articles', 'intro', { title: 'Getting started', published: true })
 * const results = await search('articles', { text: 'start', filters: { published: true } })
 * ```
 *
 * @remarks
 * Each index stores the original JSON document and an FTS5 index in the same database.
 * At creation, `searchableFields` selects which top-level strings and string array elements
 * to index. Omitting it includes every top-level text field. Recreating an existing index
 * preserves its documents and configuration. `createIndex()` is memoized per active database
 * pool instance (automatically invalidating on `deleteIndex()`, `closeDefaultPool()`, or
 * `setPool()`), so callers can invoke `await createIndex(...)` directly without keeping
 * module-global `indexReady` flags or reset helpers.
 *
 * Search matches every word as a literal prefix. Blank input browses the index.
 * BM25 scores increase with relevance, and equal scores sort by document ID.
 * Highlighted snippets use the combined `_content` field and escape HTML from documents.
 * Filters compare top-level fields by JSON value. Sorting uses SQLite's native JSON scalar
 * types, and facets count non-null values across all matches before pagination.
 *
 * Suggestions use prefix search and return a text field from each ranked document.
 * The optional field list selects labels in priority order. Fuzzy matching is unavailable.
 * Use `provider.bulkDelete(indexName, ids)` to delete multiple documents atomically.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export type { SqliteSearchProvider } from './types.js'
