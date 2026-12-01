import { trackBondFailure } from '@molecule/api-analytics'

/** Report only the error code. SQL and stored values can appear in driver messages. */
export function reportSqliteFailure(operation: string, error: unknown): void {
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  const classification = new Error()
  classification.name =
    typeof code === 'string' && /^SQLITE_[A-Z0-9_]+$/.test(code) ? code : 'SQLiteError'
  trackBondFailure({ bond: 'database-sqlite', operation, error: classification })
}

/** Run one native driver operation, retaining its original error for callers. */
export function sqliteOperation<T>(operation: string, run: () => T): T {
  try {
    return run()
  } catch (error) {
    reportSqliteFailure(operation, error)
    throw error
  }
}
