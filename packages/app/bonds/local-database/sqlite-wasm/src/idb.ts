/**
 * Minimal IndexedDB helpers used by the fallback backend, `supersede`, and `destroy`.
 *
 * @module
 */

/**
 * Checks whether an IndexedDB database with `name` already exists without
 * opening or creating it. Returns `false` if `indexedDB.databases()` is
 * unavailable or blocked.
 *
 * @param name - IndexedDB database name.
 * @returns `true` if a database with `name` is listed.
 */
export async function hasIndexedDb(name: string): Promise<boolean> {
  if (typeof indexedDB === 'undefined' || typeof indexedDB.databases !== 'function') {
    return false
  }
  try {
    const list = await indexedDB.databases()
    return list.some((entry) => entry.name === name)
  } catch (_error) {
    return false
  }
}

/**
 * Deletes an IndexedDB database by name. Resolves cleanly when the database
 * does not exist or when IndexedDB is unavailable/blocked.
 *
 * @param name - IndexedDB database name.
 */
export function deleteIndexedDb(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      resolve()
      return
    }
    let request: IDBOpenDBRequest
    try {
      request = indexedDB.deleteDatabase(name)
    } catch (_error) {
      resolve()
      return
    }
    request.onsuccess = () => resolve()
    request.onerror = () =>
      reject(
        request.error ??
          new DOMException('The IndexedDB database was not deleted.', 'UnknownError'),
      )
  })
}
