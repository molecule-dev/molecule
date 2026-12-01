import type { SearchProvider } from '@molecule/api-search'

/** SQLite search provider with atomic deletion of multiple document IDs. */
export interface SqliteSearchProvider extends SearchProvider {
  /**
   * Deletes the requested documents in one statement. Unknown IDs are ignored.
   *
   * @param indexName - Index containing the documents.
   * @param ids - Document IDs to delete.
   * @returns A promise that resolves after deletion.
   */
  bulkDelete(indexName: string, ids: readonly string[]): Promise<void>
}
