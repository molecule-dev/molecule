import { type DatabasePool, getPool, hasPool, query, withTransaction } from '@molecule/api-database'

const postgresPools = new WeakMap<DatabasePool, Promise<boolean>>()

/** Determine advisory lock support once per SQL pool. */
function isPostgres(pool: DatabasePool): Promise<boolean> {
  const cached = postgresPools.get(pool)
  if (cached) return cached
  const detected = pool.query<{ version: string }>('SELECT version() AS version').then(
    ({ rows }) => rows[0]?.version?.includes('PostgreSQL') ?? false,
    (error: unknown) => {
      if (error instanceof Error && /no such function: version/i.test(error.message)) return false
      postgresPools.delete(pool)
      throw error
    },
  )
  postgresPools.set(pool, detected)
  return detected
}

/** Serialize changes to one customer's saved instruments until commit. */
export async function withPaymentMethodOwner<T>(
  userId: string,
  work: () => Promise<T>,
): Promise<T> {
  if (!hasPool() || !getPool().transaction) return work()
  const postgres = await isPostgres(getPool())
  return withTransaction(async () => {
    if (postgres) {
      await query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `payment-methods:${userId}`,
      ])
    } else {
      await query('UPDATE "payment_method_customers" SET "customerId" = "customerId" WHERE 1 = 0')
    }
    return work()
  })
}
