/**
 * Origin-level storage quota hint and persistence request helpers.
 *
 * @module
 */

import type { LocalStorageEstimate } from '@molecule/app-local-database'

/**
 * Reports origin storage usage, quota hint, and persistence status.
 *
 * `quota` is a hint only: Chromium reports `usage + 10 GiB` and Brave reports
 * a fixed cap to limit fingerprinting. Always handle `quota-exceeded` errors on
 * write rather than pre-checking remaining bytes.
 *
 * @returns Origin storage estimate or `{ supported: false }`.
 */
export async function storageEstimate(): Promise<LocalStorageEstimate> {
  if (typeof navigator === 'undefined' || !navigator.storage?.estimate) {
    return { supported: false }
  }
  try {
    const [estimate, persisted] = await Promise.all([
      navigator.storage.estimate(),
      navigator.storage.persisted?.() ?? Promise.resolve(undefined),
    ])
    return {
      supported: true,
      ...(estimate.usage === undefined ? {} : { usage: estimate.usage }),
      ...(estimate.quota === undefined ? {} : { quota: estimate.quota }),
      ...(persisted === undefined ? {} : { persisted }),
    }
  } catch (_error) {
    return { supported: false }
  }
}

/**
 * Requests browser persistent storage protection (`navigator.storage.persist()`).
 *
 * Never called automatically by this package because Firefox displays a
 * permission prompt; applications should invoke it from an explicit user action.
 *
 * @returns Whether the persistence API is supported and whether persistence was granted.
 */
export async function requestPersistence(): Promise<{ supported: boolean; persisted: boolean }> {
  if (typeof navigator === 'undefined' || !navigator.storage?.persist) {
    return { supported: false, persisted: false }
  }
  try {
    if (await navigator.storage.persisted()) return { supported: true, persisted: true }
    return { supported: true, persisted: await navigator.storage.persist() }
  } catch (_error) {
    return { supported: true, persisted: false }
  }
}
