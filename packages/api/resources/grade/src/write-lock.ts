import { getPool, hasPool, query, withTransaction } from '@molecule/api-database'

const pendingWrites = new Map<string, Promise<void>>()

/**
 * Serialize creation for an enrollment or updates to one existing grade.
 * @param scope - The grade or enrollment whose write is being serialized.
 * @param write - The reads and mutation that must use the same transaction.
 * @returns The completed mutation's result.
 */
export async function withGradeWrite<T>(
  scope: { enrollmentId: string } | { gradeId: string },
  write: () => Promise<T>,
): Promise<T> {
  const enrollment = 'enrollmentId' in scope
  const key = enrollment ? `grades:${scope.enrollmentId}` : `grade:${scope.gradeId}`
  if (hasPool() && getPool().transaction) {
    const engine = await query<{ version: string }>('SELECT version() AS version').catch(
      (_error) => {
        // SQLite does not implement version().
        return undefined
      },
    )
    return withTransaction(async () => {
      if (engine?.rows[0]?.version?.includes('PostgreSQL')) {
        if (enrollment) {
          await query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key])
        } else {
          await query('SELECT "id" FROM "grades" WHERE "id" = $1 FOR UPDATE', [scope.gradeId])
        }
      } else {
        // Acquire SQLite's write lock before reads in a deferred transaction.
        await query('UPDATE "grades" SET "id" = "id" WHERE 1 = 0')
      }
      return write()
    })
  }

  const previous = pendingWrites.get(key)
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  pendingWrites.set(key, pending)
  try {
    await previous
    return await write()
  } finally {
    release()
    if (pendingWrites.get(key) === pending) pendingWrites.delete(key)
  }
}
