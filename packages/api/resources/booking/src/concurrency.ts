import { getPool, hasPool, type WhereCondition, withTransaction } from '@molecule/api-database'

import type { BookingRow } from './types.js'

/** Internal sentinel thrown to roll back a booking transaction on slot overlap. */
export class BookingConflictError extends Error {
  constructor() {
    super('Booking slot conflict')
    this.name = 'BookingConflictError'
  }
}

const resourceLocks = new Map<string, Promise<void>>()

/**
 * Serializes concurrent critical sections targeting the same
 * `(resourceType, resourceId)` pair within the current process.
 *
 * @param resourceType - Polymorphic target resource type.
 * @param resourceId - Target resource identifier.
 * @param fn - Critical section callback.
 * @returns The value resolved by `fn`.
 */
export async function withResourceLock<T>(
  resourceType: string,
  resourceId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = JSON.stringify([resourceType, resourceId])
  const previous = resourceLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => current)
  resourceLocks.set(key, tail)

  await previous
  try {
    return await fn()
  } finally {
    release()
    if (resourceLocks.get(key) === tail) {
      resourceLocks.delete(key)
    }
  }
}

/**
 * Runs `fn` inside a database transaction when an interactive transaction-capable
 * pool is bonded, falling back to direct execution for unit-test mocks or
 * non-transactional backends.
 *
 * @param fn - Work to execute; receives whether a real transaction and pool are active.
 * @returns The value resolved by `fn`.
 */
export async function withOptionalTransaction<T>(
  fn: (ctx: { readonly inTransaction: boolean; readonly hasRealPool: boolean }) => Promise<T>,
): Promise<T> {
  let poolBonded: boolean
  try {
    poolBonded = typeof hasPool === 'function' && hasPool()
  } catch (_error) {
    // Intentional fallback when @molecule/api-database is partially mocked without a pool bond.
    poolBonded = false
  }
  if (!poolBonded) {
    return fn({ inTransaction: false, hasRealPool: false })
  }

  let supportsTransactions: boolean
  try {
    const pool = getPool()
    supportsTransactions =
      typeof pool?.transaction === 'function' && typeof withTransaction === 'function'
  } catch (_error) {
    // Intentional fallback when pool inspection throws in non-transactional or mocked setups.
    supportsTransactions = false
  }

  if (!supportsTransactions) {
    return fn({ inTransaction: false, hasRealPool: true })
  }

  return withTransaction(() => fn({ inTransaction: true, hasRealPool: true }))
}

/**
 * Generates an ISO timestamp strictly distinct from `previousUpdatedAt` so
 * same-millisecond concurrent updates never collide on optimistic `updatedAt`
 * compare-and-set checks.
 *
 * @param previousUpdatedAt - Original row `updatedAt` value, if any.
 * @returns Monotonically advanced ISO-8601 timestamp string.
 */
export function nextUpdatedAt(previousUpdatedAt?: string): string {
  const nowMs = Date.now()
  const prevMs = typeof previousUpdatedAt === 'string' ? Date.parse(previousUpdatedAt) : Number.NaN
  let nextMs = Number.isFinite(prevMs) && nowMs <= prevMs ? prevMs + 1 : nowMs
  let iso = new Date(nextMs).toISOString()
  if (iso === previousUpdatedAt) {
    nextMs += 1
    iso = new Date(nextMs).toISOString()
  }
  return iso
}

/**
 * Builds optimistic-concurrency `updateMany` WHERE conditions matching the
 * snapshot read before authorization (`id`, `status`, optional `startTime` and
 * `endTime`, and `updatedAt` when present on the row).
 *
 * @param row - Snapshot row loaded prior to authorization.
 * @param includeSlot - When `true`, also match original `startTime` and `endTime`.
 * @returns Conditional WHERE predicates for `updateMany`.
 */
export function buildConditionalWhere(
  row: Pick<BookingRow, 'id' | 'status' | 'startTime' | 'endTime' | 'updatedAt'>,
  includeSlot: boolean,
): WhereCondition[] {
  const where: WhereCondition[] = [
    { field: 'id', operator: '=', value: row.id },
    { field: 'status', operator: '=', value: row.status },
  ]
  if (includeSlot) {
    if (row.startTime !== undefined) {
      where.push({ field: 'startTime', operator: '=', value: row.startTime })
    }
    if (row.endTime !== undefined) {
      where.push({ field: 'endTime', operator: '=', value: row.endTime })
    }
  }
  if (row.updatedAt !== undefined) {
    where.push({ field: 'updatedAt', operator: '=', value: row.updatedAt })
  }
  return where
}
