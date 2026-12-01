import { trackBondFailure } from '@molecule/api-analytics'
import { withTransaction } from '@molecule/api-database'
import type { BulkIndexResult, IndexDocument } from '@molecule/api-search'

import { search, suggest } from './search.js'
import { bulkDelete, createIndex, deleteIndex, getDocument, index } from './storage.js'
import type { SqliteSearchProvider } from './types.js'

/** Reports an operation's failure once while preserving its original rejection. */
function track<Args extends unknown[], Result>(
  operation: keyof SqliteSearchProvider,
  run: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  return async (...args) => {
    try {
      return await run(...args)
    } catch (error) {
      trackBondFailure({ bond: 'search-sqlite', operation, error })
      throw error
    }
  }
}

/** Amortizes the commit across the batch. Each upsert and its FTS triggers form one statement. */
async function bulkIndex(name: string, documents: IndexDocument[]): Promise<BulkIndexResult> {
  const result: BulkIndexResult = { indexed: 0, failed: 0, errors: Object.create(null) }
  if (!documents.length) return result
  return withTransaction(async () => {
    for (const { id, document } of documents) {
      try {
        await index(name, id, document)
        result.indexed++
      } catch (error) {
        trackBondFailure({ bond: 'search-sqlite', operation: 'bulkIndex', error })
        result.failed++
        result.errors[id] = error instanceof Error ? error.message : String(error)
      }
    }
    return result
  })
}

/**
 * Creates a SQLite FTS5 search provider that uses the currently bonded database pool.
 *
 * @returns A search provider with an additional atomic bulkDelete method.
 */
export function createProvider(): SqliteSearchProvider {
  return {
    createIndex: track('createIndex', createIndex),
    deleteIndex: track('deleteIndex', deleteIndex),
    index: track('index', index),
    bulkIndex: track('bulkIndex', bulkIndex),
    search: track('search', search),
    suggest: track('suggest', suggest),
    getDocument: track('getDocument', getDocument),
    delete: track('delete', (name: string, id: string) => bulkDelete(name, [id])),
    bulkDelete: track('bulkDelete', bulkDelete),
  }
}

/** Default SQLite search provider. Database access begins on the first operation. */
export const provider = createProvider()
