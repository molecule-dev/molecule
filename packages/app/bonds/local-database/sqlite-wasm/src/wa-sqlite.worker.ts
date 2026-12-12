/**
 * Dedicated worker running `@journeyapps/wa-sqlite`'s Asyncify build with
 * `IDBBatchAtomicVFS` as the persistent IndexedDB fallback backend.
 *
 * Loaded only when OPFS is unavailable or blocked, so pages on OPFS never
 * download its ~2.3 MB WebAssembly payload.
 *
 * @module
 */

import * as SQLite from '@journeyapps/wa-sqlite'
import SQLiteESMFactory from '@journeyapps/wa-sqlite/dist/wa-sqlite-async.mjs'
import { IDBBatchAtomicVFS } from '@journeyapps/wa-sqlite/src/examples/IDBBatchAtomicVFS.js'

import { LocalDbError } from '@molecule/app-local-database'

import { openOnWaSqlite, type WaSqliteApi } from './engine-wa-sqlite.js'
import { serveSqlHost } from './host.js'
import { deleteIndexedDb } from './idb.js'
import { databaseNamesFor } from './names.js'
import { applySimulation, workerScope } from './worker-scope.js'

const wasmUrl = new URL('./wa-sqlite-async.wasm', import.meta.url).href

interface Vfs {
  close(): Promise<void> | void
}

type VfsFactory = {
  create(name: string, module: unknown, options: { lockPolicy: string }): Promise<Vfs>
}

const hasFactory = (value: object): value is VfsFactory =>
  'create' in value && typeof value.create === 'function'

/** Instantiates `IDBBatchAtomicVFS` using wa-sqlite's runtime static `create()` factory. */
async function createVfs(name: string, module: unknown): Promise<Vfs> {
  const vfsClass: object = IDBBatchAtomicVFS
  if (!hasFactory(vfsClass)) {
    throw new LocalDbError('unavailable', 'This wa-sqlite build has no IDBBatchAtomicVFS.create().')
  }
  // One connection per database is coordinated by Web Locks on the page side.
  return vfsClass.create(name, module, { lockPolicy: 'exclusive' })
}

serveSqlHost(workerScope(), async (init) => {
  applySimulation(init.simulate)
  if (init.backend !== 'indexeddb') {
    throw new LocalDbError('unavailable', `This worker has no ${init.backend} backend.`)
  }
  const names = databaseNamesFor(init.namespace, init.name)
  // Probe IndexedDB first so private-mode blocks fail cleanly before instantiating WASM.
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(`${names.idbSqlite}:check`)
    request.onerror = () =>
      reject(request.error ?? new DOMException('IndexedDB did not open.', 'UnknownError'))
    request.onsuccess = () => {
      request.result.close()
      indexedDB.deleteDatabase(`${names.idbSqlite}:check`)
      resolve()
    }
  })
  const module: unknown = await SQLiteESMFactory({ locateFile: () => wasmUrl })
  const sqlite3 = SQLite.Factory(module)
  const vfs = await createVfs(names.idbSqlite, module)
  sqlite3.vfs_register(vfs as never, false)
  return openOnWaSqlite(sqlite3 satisfies WaSqliteApi, {
    vfs: names.idbSqlite,
    closeVfs: async () => {
      await vfs.close()
    },
    remove: () => deleteIndexedDb(names.idbSqlite),
  })
})
