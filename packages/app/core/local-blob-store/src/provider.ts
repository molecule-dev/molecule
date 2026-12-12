/**
 * Bond accessors for `@molecule/app-local-blob-store`.
 *
 * Provider packages (e.g. `@molecule/app-local-blob-store-web`) register via
 * `setProvider()` at app startup; application code uses `openLocalBlobStore()`
 * and `destroyLocalBlobStore()`.
 *
 * @module
 */

import { bond, get as bondGet, isBonded } from '@molecule/app-bond'

import { LocalBlobError } from './errors.js'
import type { LocalBlobStore, LocalBlobStoreProvider, OpenLocalBlobStoreOptions } from './types.js'

const BOND_TYPE = 'local-blob-store'

/**
 * Registers a local blob store provider as the active singleton.
 *
 * @param provider - Local blob store provider implementation to bond.
 */
export const setProvider = (provider: LocalBlobStoreProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded local blob store provider, throwing an `'unavailable'`
 * {@link LocalBlobError} if none is configured.
 *
 * @returns The bonded {@link LocalBlobStoreProvider}.
 * @throws {LocalBlobError} With code `'unavailable'` when no provider is bonded.
 */
export const getProvider = (): LocalBlobStoreProvider => {
  const provider = bondGet<LocalBlobStoreProvider>(BOND_TYPE)
  if (!provider) {
    throw new LocalBlobError(
      'unavailable',
      'Local blob store provider not configured. Call setProvider() first.',
    )
  }
  return provider
}

/**
 * Checks whether a local blob store provider is currently bonded.
 *
 * @returns `true` when a provider is bonded.
 */
export const hasProvider = (): boolean => isBonded(BOND_TYPE)

/**
 * Opens a named local blob store using the bonded provider.
 *
 * @param options - Logical store name.
 * @returns Open {@link LocalBlobStore} handle.
 */
export const openLocalBlobStore = (options: OpenLocalBlobStoreOptions): Promise<LocalBlobStore> =>
  getProvider().open(options)

/**
 * Destroys all data for the named blob store using the bonded provider.
 *
 * @param name - Logical store name to remove.
 */
export const destroyLocalBlobStore = (name: string): Promise<void> => getProvider().destroy(name)
