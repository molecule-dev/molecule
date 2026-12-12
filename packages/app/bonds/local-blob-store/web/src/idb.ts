/**
 * Minimal Promise wrappers over IndexedDB for blob storage and cleanup.
 *
 * @module
 */

/**
 * Wraps an `IDBRequest` in a Promise.
 *
 * @param request - IndexedDB request.
 * @returns Resolved request result.
 */
export const idbRequest = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () =>
      reject(request.error ?? new DOMException('The IndexedDB request failed.', 'UnknownError'))
  })

/**
 * Resolves when an `IDBTransaction` commits durably, or rejects on abort/error
 * (including `QuotaExceededError`).
 *
 * @param transaction - Active IndexedDB transaction.
 */
export const idbDone = (transaction: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () =>
      reject(
        transaction.error ??
          new DOMException('The IndexedDB transaction was aborted.', 'AbortError'),
      )
    transaction.onerror = () =>
      reject(
        transaction.error ?? new DOMException('The IndexedDB transaction failed.', 'UnknownError'),
      )
  })

/**
 * Opens (or upgrades) an IndexedDB database.
 *
 * @param name - Database name.
 * @param version - Schema version integer.
 * @param upgrade - Upgrade callback invoked during `onupgradeneeded`.
 * @returns Open `IDBDatabase`.
 */
export function openIndexedDb(
  name: string,
  version: number,
  upgrade: (db: IDBDatabase) => void,
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new DOMException('This browser has no IndexedDB.', 'NotSupportedError'))
      return
    }
    const request = indexedDB.open(name, version)
    request.onupgradeneeded = () => upgrade(request.result)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () =>
      reject(request.error ?? new DOMException('IndexedDB did not open.', 'UnknownError'))
    request.onblocked = () =>
      reject(new DOMException('IndexedDB is blocked by another connection.', 'InvalidStateError'))
  })
}

/**
 * Deletes an IndexedDB database if IndexedDB is available.
 *
 * @param name - Database name to delete.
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
      // Blocked outright (e.g. private browsing): nothing could have been stored there.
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
