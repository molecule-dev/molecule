import {
  getActiveTransaction,
  getPool,
  hasPool,
  query,
  withTransaction,
} from '@molecule/api-database'

/** Whether the bonded store can hold a lock across a compound write. */
export function supportsWorkspaceTransactions(): boolean {
  return Boolean(getActiveTransaction() || (hasPool() && getPool().transaction))
}

/** Serialize membership and invitation writes for the same workspace. */
export async function withWorkspaceWrite<T>(id: string, work: () => Promise<T>): Promise<T> {
  if (!supportsWorkspaceTransactions()) return work()
  return withTransaction(async () => {
    await query('UPDATE "workspaces" SET "updatedAt" = "updatedAt" WHERE "id" = $1', [id])
    return work()
  })
}

/** Protect slug allocation and its corresponding writes from competing transactions. */
export async function withWorkspaceSlug<T>(work: () => Promise<T>): Promise<T> {
  if (!supportsWorkspaceTransactions()) return work()
  const dialect = await getPool()
    .query<{ version: string }>('SELECT version() AS version')
    .catch((error: unknown) => {
      if (error instanceof Error && /no such function: version/i.test(error.message)) return null
      throw error
    })
  return withTransaction(async () => {
    if (dialect?.rows[0]?.version?.includes('PostgreSQL')) {
      await query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        'molecule-workspaces:slug',
      ])
    } else {
      await query('UPDATE "workspaces" SET "slug" = "slug" WHERE 1 = 0')
    }
    return work()
  })
}
