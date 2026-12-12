/**
 * Bond accessors for `@molecule/app-local-database`.
 *
 * Provider packages (e.g. `@molecule/app-local-database-sqlite-wasm`) register
 * via `setProvider()` at app startup; application code consumes the bonded
 * provider through `openLocalDatabase()`, `destroyLocalDatabase()`,
 * `estimateLocalStorage()`, and `requestLocalPersistence()`.
 *
 * @module
 */

import { bond, get as bondGet, isBonded } from '@molecule/app-bond'

import { LocalDbError } from './errors.js'
import type {
  LocalDatabase,
  LocalDatabaseProvider,
  LocalStorageEstimate,
  OpenLocalDatabaseOptions,
} from './types.js'

const BOND_TYPE = 'local-database'

/**
 * Registers a local database provider as the active singleton.
 *
 * @param provider - Local database provider implementation to bond.
 */
export const setProvider = (provider: LocalDatabaseProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded local database provider, throwing a `'unavailable'`
 * {@link LocalDbError} if none is configured.
 *
 * @returns The bonded {@link LocalDatabaseProvider}.
 * @throws {LocalDbError} With code `'unavailable'` when no provider is bonded.
 */
export const getProvider = (): LocalDatabaseProvider => {
  const provider = bondGet<LocalDatabaseProvider>(BOND_TYPE)
  if (!provider) {
    throw new LocalDbError(
      'unavailable',
      'Local database provider not configured. Call setProvider() first.',
    )
  }
  return provider
}

/**
 * Checks whether a local database provider is currently bonded.
 *
 * @returns `true` when a provider is bonded.
 */
export const hasProvider = (): boolean => isBonded(BOND_TYPE)

/**
 * Opens (or joins) a named local database using the bonded provider.
 *
 * @param options - Database name and optional SQL migrations.
 * @returns Open {@link LocalDatabase} handle.
 */
export const openLocalDatabase = (options: OpenLocalDatabaseOptions): Promise<LocalDatabase> =>
  getProvider().open(options)

/**
 * Destroys the named local database using the bonded provider.
 *
 * @param name - Logical database name to remove.
 */
export const destroyLocalDatabase = (name: string): Promise<void> => getProvider().destroy(name)

/**
 * Returns the provider's origin storage estimate, or `{ supported: false }` if
 * the bonded provider does not implement `estimate()`.
 *
 * @returns Origin storage usage/quota hint.
 */
export const estimateLocalStorage = async (): Promise<LocalStorageEstimate> => {
  const provider = getProvider()
  if (typeof provider.estimate !== 'function') return { supported: false }
  return provider.estimate()
}

/**
 * Requests persistent storage protection from the runtime via the bonded
 * provider, or returns `{ supported: false, persisted: false }` if unsupported.
 * Call only from a user action because some browsers show a permission prompt.
 *
 * @returns Support and persistence grant status.
 */
export const requestLocalPersistence = async (): Promise<{
  supported: boolean
  persisted: boolean
}> => {
  const provider = getProvider()
  if (typeof provider.requestPersistence !== 'function') {
    return { supported: false, persisted: false }
  }
  return provider.requestPersistence()
}
