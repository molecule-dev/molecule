/**
 * Loads the optional `@molecule/api-database` peer only when it is installed.
 *
 * @module
 */

import type * as Database from '@molecule/api-database'

/** The `@molecule/api-database` module. */
export type DatabaseModule = typeof Database

/**
 * Whether an import failed because `@molecule/api-database` itself is not
 * installed — not because something it imports is missing, which must surface.
 * Node names the missing package in quotes (`Cannot find package
 * '@molecule/api-database' imported from …`); a missing dependency of the
 * package only shows the package in the unquoted "imported from" path.
 *
 * @param error - The thrown value.
 * @returns `true` for `ERR_MODULE_NOT_FOUND` naming `@molecule/api-database`.
 */
export function isDatabasePackageMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { code?: unknown }).code === 'ERR_MODULE_NOT_FOUND' &&
    error.message.includes("'@molecule/api-database'")
  )
}

/**
 * Imports `@molecule/api-database` if it is installed.
 *
 * @returns The module, or `undefined` when the package is not installed.
 * @throws {Error} Any other load failure, including a missing dependency of the package.
 */
export async function importDatabaseIfInstalled(): Promise<DatabaseModule | undefined> {
  try {
    return await import('@molecule/api-database')
  } catch (error) {
    if (isDatabasePackageMissing(error)) return undefined
    throw error
  }
}
