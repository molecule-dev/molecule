/**
 * Dedicated worker running `@sqlite.org/sqlite-wasm` for the OPFS (`opfs-sahpool`)
 * and in-memory backends.
 *
 * Bundled into `dist/sqlite-wasm.worker.js` with `dist/sqlite3.wasm` sitting
 * directly beside it so standard `new URL('./sqlite3.wasm', import.meta.url)`
 * works out of the box in Vite dev, Vite production builds, and other bundlers.
 *
 * @module
 */

import sqlite3InitModule, { type Sqlite3Static } from '@sqlite.org/sqlite-wasm'

import { type LocalDatabaseBackend, LocalDbError } from '@molecule/app-local-database'

import { openInMemory, openOnOpfs } from './engine-sqlite-wasm.js'
import { serveSqlHost } from './host.js'
import { deleteIndexedDb, hasIndexedDb } from './idb.js'
import { databaseNamesFor } from './names.js'
import { opfsDirectory, opfsRemoveTree } from './opfs.js'
import { applySimulation, sleep, workerScope } from './worker-scope.js'

const wasmUrl = new URL('./sqlite3.wasm', import.meta.url).href

/** Emscripten init signature accepted at runtime by `@sqlite.org/sqlite-wasm`. */
const initSqlite: (options: {
  locateFile: () => string
  print: () => void
  printErr: () => void
}) => Promise<Sqlite3Static> = sqlite3InitModule

let lastVfsError: unknown = null
let library: Promise<Sqlite3Static> | null = null

const load = (): Promise<Sqlite3Static> => {
  // Capture the OPFS VFS error channel (the only place sqlite-wasm surfaces the
  // underlying QuotaExceededError / short write error behind SQLITE_IOERR),
  // while silencing the benign warning about COOP/COEP for the unused OPFS VFS.
  const error = (...parts: unknown[]): void => {
    lastVfsError = parts.find((part) => part instanceof Error) ?? lastVfsError
  }
  Object.assign(globalThis, {
    sqlite3ApiConfig: { warn: () => undefined, log: () => undefined, error },
  })
  library ??= initSqlite({
    locateFile: () => wasmUrl,
    print: () => undefined,
    printErr: () => undefined,
  })
  return library
}

serveSqlHost(workerScope(), async (init) => {
  applySimulation(init.simulate)
  const names = databaseNamesFor(init.namespace, init.name)
  const sqlite3 = await load()
  if (init.backend === 'memory') return openInMemory(sqlite3)
  if (init.backend !== 'opfs') {
    throw new LocalDbError('unavailable', `This worker has no ${init.backend} backend.`)
  }

  let supersededBackends: LocalDatabaseBackend[] | undefined
  if (!init.supersede && (await hasIndexedDb(names.idbSqlite))) {
    supersededBackends = ['indexeddb']
  }

  const engine = await openOnOpfs(sqlite3, {
    vfs: names.opfsVfs,
    directory: names.opfsSqliteDir,
    takeStorageError: () => {
      const captured = lastVfsError
      lastVfsError = null
      return captured
    },
    removeLeftovers: async () => {
      await opfsRemoveTree(names.opfsSqliteDir)
      await deleteIndexedDb(names.idbSqlite).catch((_error) => {
        // Best-effort cleanup of any fallback database during handle destroy.
      })
      await opfsDirectory(names.opfsRoot, false)
        .then((root) => root?.removeEntry(names.key))
        .catch((_error) => {
          // Account directory stays intact if sibling stores (e.g. blobs/) still exist.
        })
    },
    sleep,
    ...(supersededBackends ? { supersededBackends } : {}),
  })

  if (init.supersede) {
    // Drop any stale IndexedDB fallback copy so it cannot resurface on a later OPFS failure.
    void deleteIndexedDb(names.idbSqlite).catch((_error) => {
      // Best-effort cleanup of stale fallback database.
    })
  }

  return engine
})
