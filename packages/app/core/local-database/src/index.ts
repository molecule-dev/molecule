/**
 * Provider-neutral client-side SQL database interface, typed errors, SQL
 * migration runner, and bond accessors for Molecule apps.
 *
 * Wire a concrete provider once at app startup (for example
 * `@molecule/app-local-database-sqlite-wasm` in browsers or a native SQLite
 * provider in mobile shells), then open databases through
 * {@link openLocalDatabase}.
 *
 * @example
 * ```ts
 * import { openLocalDatabase } from '@molecule/app-local-database'
 *
 * const db = await openLocalDatabase({
 *   name: 'user-123',
 *   migrations: [
 *     {
 *       version: 1,
 *       name: 'init',
 *       statements: ['CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, body TEXT NOT NULL)'],
 *     },
 *   ],
 * })
 * await db.exec('INSERT INTO notes (id, body) VALUES (?, ?)', ['n1', 'Hello offline'])
 * const rows = await db.query<{ id: string; body: string }>('SELECT id, body FROM notes')
 * await db.close()
 * ```
 *
 * @module
 */

export * from './errors.js'
export * from './migrations.js'
export * from './provider.js'
export * from './types.js'
