/**
 * Public factory for `@molecule/app-local-database-sqlite-wasm`: creates a
 * {@link LocalDatabaseProvider} backed by `@sqlite.org/sqlite-wasm` (OPFS /
 * memory) and `@journeyapps/wa-sqlite` (IndexedDB), plus `probe()`.
 *
 * @module
 */

import type {
  LocalDatabaseInfo,
  LocalDatabaseProvider,
  LocalStorageEstimate,
} from '@molecule/app-local-database'

import { openWebDatabase, type WebDatabaseConfig } from './client.js'
import { deleteIndexedDb } from './idb.js'
import { databaseNamesFor, validateNamespace } from './names.js'
import { opfsDirectory, opfsRemoveTree } from './opfs.js'
import type { Simulate, WebDatabaseBackend } from './protocol.js'
import { requestPersistence, storageEstimate } from './storage.js'

/** Default storage namespace used when {@link SqliteWasmProviderOptions.namespace} is omitted. */
const DEFAULT_NAMESPACE = 'molecule'

/** Configuration options for {@link createProvider}. */
export interface SqliteWasmProviderOptions {
  /**
   * Application namespace prefix for every OPFS directory, IndexedDB database,
   * Web Lock, and BroadcastChannel. Must match `/^[a-z0-9_-]{1,64}$/`.
   * Defaults to `'molecule'`; pass an app-specific name if multiple apps share an origin.
   */
  namespace?: string
  /**
   * Ordered storage backends to attempt, best first.
   * Defaults to `['opfs', 'indexeddb', 'memory']`.
   */
  backends?: readonly WebDatabaseBackend[]
  /**
   * When `true` (default), opening on OPFS deletes any stale IndexedDB copy for
   * the same logical name. Set to `false` to leave the older copy untouched and
   * report it in `info().supersededBackends` so the app can migrate it first.
   */
  supersede?: boolean
}

/** Browser feature flags captured before probing backends. Presence alone is not proof of access. */
export interface StorageFeatures {
  secureContext: boolean
  workers: boolean
  webAssembly: boolean
  opfsApi: boolean
  indexedDbApi: boolean
  webLocks: boolean
  broadcastChannel: boolean
}

/** Diagnostic report returned by {@link SqliteWasmDatabaseProvider.probe}. */
export interface StorageProbe {
  features: StorageFeatures
  /** Active database info (with every attempted backend), or the failure error. */
  database: LocalDatabaseInfo | { error: string }
  /** Origin-level storage usage/quota hint. */
  estimate: LocalStorageEstimate
  /** Single-line human-readable summary suitable for consoles and bug reports. */
  summary: string
}

/** {@link LocalDatabaseProvider} extended with a non-destructive {@link probe} diagnostic helper. */
export interface SqliteWasmDatabaseProvider extends LocalDatabaseProvider {
  /**
   * Opens a throwaway database using the exact production detection path,
   * reports which backend was selected and why earlier ones failed, then
   * removes the throwaway database. Touches no application data.
   */
  probe(): Promise<StorageProbe>
  estimate(): Promise<LocalStorageEstimate>
  requestPersistence(): Promise<{ supported: boolean; persisted: boolean }>
}

const DEFAULT_BACKENDS: readonly WebDatabaseBackend[] = ['opfs', 'indexeddb', 'memory']

const readFeatures = (): StorageFeatures => ({
  secureContext: typeof isSecureContext !== 'undefined' && isSecureContext,
  workers: typeof Worker !== 'undefined',
  webAssembly: typeof WebAssembly !== 'undefined',
  opfsApi:
    typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function',
  indexedDbApi: typeof indexedDB !== 'undefined',
  webLocks: typeof navigator !== 'undefined' && 'locks' in navigator,
  broadcastChannel: typeof BroadcastChannel !== 'undefined',
})

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const settle = async (work: Promise<unknown>): Promise<void> => {
  await work.catch((_error) => {
    // Best-effort cleanup across backends that may be missing or empty.
  })
}

/**
 * Internal factory shared by {@link createProvider} and the `/testing` entry's
 * `createTestProvider`.
 *
 * @param options - Provider configuration plus optional test-only simulation switches.
 * @returns Configured {@link SqliteWasmDatabaseProvider}.
 */
export function createInternalProvider(
  options: SqliteWasmProviderOptions & { simulate?: Simulate } = {},
): SqliteWasmDatabaseProvider {
  const namespace = validateNamespace(
    options.namespace === undefined ? DEFAULT_NAMESPACE : options.namespace,
  )
  const backends = options.backends ? [...options.backends] : [...DEFAULT_BACKENDS]
  const supersede = options.supersede ?? true
  const config: WebDatabaseConfig = {
    namespace,
    backends,
    supersede,
    ...(options.simulate ? { simulate: options.simulate } : {}),
  }

  /** Removes the `<namespace>/<key>` account folder once both SQLite and blobs (if any) are gone. */
  const removeEmptyAccountDir = async (name: string): Promise<void> => {
    const names = databaseNamesFor(namespace, name)
    const root = await opfsDirectory(names.opfsRoot, false)
    // Intentionally non-recursive: only removes `<key>` when no sibling `blobs/` directory remains.
    await root?.removeEntry(names.key)
  }

  const provider: SqliteWasmDatabaseProvider = {
    open: ({ name, migrations }) => openWebDatabase(config, name, migrations ?? []),

    async destroy(name) {
      const names = databaseNamesFor(namespace, name)
      // First destroy through a live connection so any open owner/follower tabs
      // close cleanly and emit `destroyed`. Empty migrations allow destroying
      // databases created by newer app builds as well.
      await settle(openWebDatabase(config, name, []).then((db) => db.destroy()))
      // Then clear both backend locations directly in case an earlier visit used a fallback.
      await Promise.all([
        settle(opfsRemoveTree(names.opfsSqliteDir)),
        settle(deleteIndexedDb(names.idbSqlite)),
      ])
      await settle(removeEmptyAccountDir(name))
    },

    estimate: storageEstimate,
    requestPersistence,

    async probe(): Promise<StorageProbe> {
      const name = `probe-${Math.random().toString(36).slice(2, 10)}`
      let databaseInfo: StorageProbe['database']
      try {
        const db = await provider.open({ name })
        databaseInfo = await db.info()
        await db.close()
      } catch (error) {
        databaseInfo = { error: errorMessage(error) }
      }
      await settle(provider.destroy(name))
      const estimate = await storageEstimate()
      const why = (attempts: { backend: string; ok: boolean; error?: string }[]): string =>
        attempts
          .filter((attempt) => !attempt.ok)
          .map((attempt) => `${attempt.backend} failed: ${attempt.error ?? 'unknown'}`)
          .join('; ')
      const databaseLine =
        'error' in databaseInfo
          ? `database: none (${databaseInfo.error})`
          : `database: ${databaseInfo.backend}${databaseInfo.persistent ? '' : ' (NOT persistent)'} on ${databaseInfo.engine}, fts5 ${databaseInfo.fts5 ? 'yes' : 'no'}${why(databaseInfo.attempts) ? ` [${why(databaseInfo.attempts)}]` : ''}`
      const storageLine = estimate.supported
        ? `storage: ${Math.round((estimate.usage ?? 0) / 1024)} KiB used, persisted ${estimate.persisted === undefined ? 'unknown' : estimate.persisted ? 'yes' : 'no'}`
        : 'storage: not reported'
      return {
        features: readFeatures(),
        database: databaseInfo,
        estimate,
        summary: `${databaseLine} | ${storageLine}`,
      }
    },
  }

  return provider
}

/**
 * Creates a browser SQLite WebAssembly provider for `@molecule/app-local-database`.
 *
 * Nothing executes at import or factory call time; workers and WebAssembly are
 * loaded lazily on the first `open()`.
 *
 * @param options - Optional provider configuration (`namespace` defaults to `'molecule'`).
 * @returns Configured provider implementing `open`, `destroy`, `estimate`, `requestPersistence`, and `probe`.
 */
export function createProvider(
  options: SqliteWasmProviderOptions = {},
): SqliteWasmDatabaseProvider {
  return createInternalProvider({
    ...(options.namespace !== undefined ? { namespace: options.namespace } : {}),
    ...(options.backends ? { backends: options.backends } : {}),
    ...(options.supersede !== undefined ? { supersede: options.supersede } : {}),
  })
}
