/**
 * `@molecule/app-local-database-sqlite-wasm` — browser SQLite WebAssembly
 * provider for `@molecule/app-local-database`.
 *
 * Runs SQLite off the UI thread inside a dedicated worker on the best storage
 * backend the browser actually allows (verified by opening, migrating, writing,
 * and reading back — never by feature sniffing alone):
 *
 * 1. **`opfs`** — `@sqlite.org/sqlite-wasm` (`3.55.0-build1`, SQLite **3.55.0**)
 *    via its `opfs-sahpool` VFS on the Origin Private File System. Needs no
 *    COOP/COEP headers, so embedded third-party content continues to work.
 * 2. **`indexeddb`** — `@journeyapps/wa-sqlite` (`2.0.11`, SQLite **3.53.0**)
 *    Asyncify build with `IDBBatchAtomicVFS` when OPFS is unavailable or
 *    blocked. Its ~2.3 MB WebAssembly payload is fetched only by browsers that
 *    fall back to IndexedDB.
 * 3. **`memory`** — `@sqlite.org/sqlite-wasm` with no backing file
 *    (`persistent: false`).
 *
 * Multiple tabs on the same origin coordinate a single connection via Web
 * Locks and per-tab BroadcastChannels: one owning tab runs the worker while
 * follower tabs forward statements directly to that worker without loading
 * SQLite. Nothing executes at import time; workers and WebAssembly are loaded
 * lazily on the first `open()`.
 *
 * @example
 * ```ts
 * import { setProvider, openLocalDatabase } from '@molecule/app-local-database'
 * import { createProvider } from '@molecule/app-local-database-sqlite-wasm'
 *
 * const provider = createProvider({ namespace: 'myapp' }) // or createProvider() (defaults to 'molecule')
 * setProvider(provider)
 *
 * const db = await openLocalDatabase({
 *   name: 'user-123',
 *   migrations: [
 *     {
 *       version: 1,
 *       name: 'init',
 *       statements: ['CREATE TABLE items (id TEXT PRIMARY KEY, body TEXT NOT NULL)'],
 *     },
 *   ],
 * })
 * ```
 *
 * @remarks
 * **SQLite version compatibility:** Because `opfs` / `memory` run SQLite
 * **3.55.0** (`@sqlite.org/sqlite-wasm` 3.55.0-build1) and `indexeddb` runs
 * SQLite **3.53.0** (`@journeyapps/wa-sqlite` 2.0.11), keep application schemas
 * and queries compatible with SQLite **3.53.0+**. Both builds compile with
 * FTS5 enabled (`info().fts5` reports it from the live engine).
 *
 * **One copy per logical name (`supersede`):** By default (`supersede: true`),
 * opening on `opfs` removes any stale `indexeddb` copy of the same name so
 * older fallback data cannot resurface later. Pass `supersede: false` to keep
 * the older copy intact and inspect `info().supersededBackends` so your app
 * can migrate local data explicitly.
 *
 * **Offline PWA caching:** This package declares `molecule.pwaPrecache` (for
 * the SQLite worker and `sqlite3.wasm`) and `molecule.pwaRuntimeCaching` (for
 * the `wa-sqlite` fallback pair on first use). Apps using
 * `@molecule/app-vite-config-default` pick these up automatically with zero
 * app-side Vite configuration.
 *
 * **Testing:** Import `createMemoryProvider()` from
 * `@molecule/app-local-database-sqlite-wasm/testing` in Vitest to run against
 * the real `@sqlite.org/sqlite-wasm` Node build in memory without workers, or
 * `createTestProvider({ namespace, simulate })` in Playwright to force backend
 * fallback paths.
 *
 * **Browser support (probe with `provider.probe()` to verify in target browsers):**
 *
 * | Browser and mode | Expected backend | Notes |
 * | --- | --- | --- |
 * | Chromium, normal | `opfs` | Verified |
 * | Chromium, incognito | `opfs` | In memory; cleared when the window closes |
 * | Brave, normal | `opfs` | Brave disables the file picker API, not OPFS |
 * | Brave private / Tor / aggressive Shields | varies | Verify with `probe()` |
 * | Firefox 111+, normal | `opfs` | Supported per MDN |
 * | Firefox, private | `indexeddb` | Session-scoped fallback |
 * | Safari 16.4+, normal | `opfs` | Subject to 7-day script-writable eviction unless installed |
 * | Safari, private | `indexeddb` or `memory` | Depends on WebKit storage policy |
 *
 * @module
 */

export type { DatabaseNames } from './names.js'
export { databaseNamesFor, storageKey, validateNamespace } from './names.js'
export type { WebDatabaseBackend } from './protocol.js'
export type {
  SqliteWasmDatabaseProvider,
  SqliteWasmProviderOptions,
  StorageFeatures,
  StorageProbe,
} from './provider.js'
export { createProvider } from './provider.js'
export { requestPersistence, storageEstimate } from './storage.js'
