/**
 * Declarative SQL migration runner backed by `PRAGMA user_version`.
 *
 * Migration steps are plain SQL strings rather than functions so they can cross
 * worker boundaries and run identically on whichever page takes ownership.
 *
 * @module
 */

import { LocalDbError } from './errors.js'
import type { LocalDbMigration, SqlExecutor } from './types.js'

/** Minimal execution target required by {@link runMigrations}. */
export interface MigrationTarget extends SqlExecutor {
  /**
   * Executes `fn` inside a single atomic transaction, rolling back on throw.
   *
   * @param fn - Migration step callback.
   * @returns Value returned by `fn`.
   */
  atomically<T>(fn: () => Promise<T>): Promise<T>
}

/** Summary returned by {@link runMigrations}. */
export interface MigrationResult {
  /** Schema version before migrations ran. */
  from: number
  /** Schema version after migrations completed. */
  to: number
  /** Ordered list of migration version numbers applied in this call. */
  applied: number[]
}

/**
 * Validates that every migration has a unique positive integer version and
 * returns a new array sorted in ascending version order.
 *
 * @param migrations - Unordered migration definitions.
 * @returns Validated, ascending-sorted migrations.
 * @throws {LocalDbError} With code `'invalid'` on duplicate or non-positive/non-integer versions.
 */
export function orderMigrations(migrations: readonly LocalDbMigration[]): LocalDbMigration[] {
  const ordered = [...migrations].sort((a, b) => a.version - b.version)
  let previous = 0
  for (const step of ordered) {
    if (!Number.isInteger(step.version) || step.version < 1) {
      throw new LocalDbError(
        'invalid',
        `Migration "${step.name}" has version ${step.version}; versions are integers from 1.`,
      )
    }
    if (step.version === previous) {
      throw new LocalDbError('invalid', `Two migrations have version ${step.version}.`)
    }
    previous = step.version
  }
  return ordered
}

/**
 * Applies migrations newer than the database's `PRAGMA user_version`, each in
 * its own transaction together with the version bump so a failing step leaves
 * the database cleanly at the preceding version.
 *
 * Passing an empty list skips the `schema-too-new` check and leaves the
 * database as it is.
 *
 * @param target - Database target capable of atomic execution.
 * @param migrations - Migration steps to apply.
 * @returns Version transition summary `{ from, to, applied }`.
 * @throws {LocalDbError} With code `'schema-too-new'` if stored version exceeds the newest step, or `'sql'` if a step fails.
 */
export async function runMigrations(
  target: MigrationTarget,
  migrations: readonly LocalDbMigration[],
): Promise<MigrationResult> {
  const ordered = orderMigrations(migrations)
  const rows = await target.query<{ user_version: number }>('PRAGMA user_version')
  const from = Number(rows[0]?.user_version ?? 0)
  const newest = ordered.at(-1)?.version ?? 0
  if (ordered.length > 0 && from > newest) {
    throw new LocalDbError(
      'schema-too-new',
      `The local database is at schema version ${from}, this build knows up to ${newest}.`,
    )
  }

  const applied: number[] = []
  let to = from
  for (const step of ordered) {
    if (step.version <= from) continue
    try {
      await target.atomically(async () => {
        for (const sql of step.statements) await target.exec(sql)
        await target.exec(`PRAGMA user_version = ${step.version}`)
      })
    } catch (error) {
      if (error instanceof LocalDbError) {
        throw new LocalDbError(
          error.code,
          `Migration ${step.version} "${step.name}" failed: ${error.message}`,
          { sqliteCode: error.sqliteCode, cause: error },
        )
      }
      throw error
    }
    applied.push(step.version)
    to = step.version
  }
  return { from, to, applied }
}
