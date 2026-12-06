/**
 * Database migrator bond accessor.
 *
 * Bond packages (e.g. `@molecule/api-database-sqlite`, `@molecule/api-database-postgresql`)
 * register their `createMigrator` factory via `setMigrator()` during bond setup so
 * `src/scripts/migrate.ts` and app startup can run migrations through `@molecule/api-database`
 * without importing a concrete database driver directly.
 *
 * @module
 */

import { bond, isBonded, require as bondRequire } from '@molecule/api-bond'

const BOND_TYPE = 'database-migrator'

/**
 * Options passed to a bonded database migrator.
 */
export interface DatabaseMigrationOptions {
  /**
   * Optional ledger namespace for applying a second SQL directory (such as `__setup__`)
   * without filename collisions against `migrations/`.
   */
  namespace?: string
  /**
   * Optional companion directories whose existing filenames can be adopted in the
   * migration ledger without replaying their SQL.
   */
  legacyDirectories?: string[]
}

/**
 * Factory returning a zero-argument migration runner for a SQL directory.
 */
export type DatabaseMigratorFactory = (
  migrationsDir: string,
  options?: DatabaseMigrationOptions,
) => () => Promise<void>

/**
 * Registers a database migrator factory as the active singleton.
 *
 * @param factory - The migrator factory (e.g. `createMigrator` from a database bond).
 */
export const setMigrator = (factory: DatabaseMigratorFactory): void => {
  bond(BOND_TYPE, factory)
}

/**
 * Retrieves the bonded database migrator factory, throwing if none is configured.
 *
 * @returns The bonded migrator factory.
 * @throws {Error} If no migrator factory has been bonded.
 */
export const getMigrator = (): DatabaseMigratorFactory => {
  try {
    return bondRequire<DatabaseMigratorFactory>(BOND_TYPE)
  } catch (error) {
    throw new Error('Database migrator not configured. Call setMigrator() first.', { cause: error })
  }
}

/**
 * Checks whether a database migrator factory is currently bonded.
 *
 * @returns `true` if a migrator factory is bonded.
 */
export const hasMigrator = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Runs all SQL migrations in `migrationsDir` through the bonded migrator.
 *
 * @param migrationsDir - Absolute path to the directory containing ordered `*.sql` files.
 * @param options - Optional migration options (such as a ledger `namespace`).
 * @returns A promise that resolves once all pending migrations have been applied.
 */
export const runMigrations = async (
  migrationsDir: string,
  options?: DatabaseMigrationOptions,
): Promise<void> => {
  await getMigrator()(migrationsDir, options)()
}
