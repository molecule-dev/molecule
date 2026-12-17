/**
 * Failure telemetry for the Turso bond (`bond.failure` via `trackBondFailure`).
 *
 * Only a class-stable name and code are reported — never the error message,
 * the SQL, the bound values, the URL or the token: a SQLite message can quote
 * the data that violated a constraint.
 *
 * @module
 */

import { trackBondFailure } from '@molecule/api-analytics'

/** The bond id `bond.failure` events carry. */
const BOND = 'database-turso'

/**
 * Reports a failed Turso operation.
 *
 * @param operation - What the bond was doing (`query`, `begin`, `commit`, `rollback`, `close`).
 * @param name - The failure class (`TursoHttp401`, `TursoNetworkError`, `SQLITE_CONSTRAINT_UNIQUE`, …).
 * @param detail - An optional class-stable code (a server error code, an abort reason name).
 */
export function reportTursoFailure(operation: string, name: string, detail?: string): void {
  trackBondFailure({ bond: BOND, operation, error: { name }, ...(detail ? { detail } : {}) })
}
