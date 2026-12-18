/**
 * Per-user serialization locks for security-critical auth mutations.
 *
 * {@link withUserLock} serializes concurrent in-process operations targeting the same user id.
 * {@link withUserTransactionLock} additionally opens a database transaction when the bonded
 * pool supports interactive transactions and best-effort acquires a PostgreSQL transaction-scoped
 * advisory lock (`pg_advisory_xact_lock`) inside a savepoint so multi-replica deployments also
 * serialize cleanly without breaking SQLite/MySQL/mock pools.
 *
 * @module
 */

import { AsyncLocalStorage } from 'node:async_hooks'

import {
  type DatabasePool,
  getActiveTransaction,
  getPool,
  hasPool,
  withTransaction,
} from '@molecule/api-database'

import { getUserResourceHooks, type UserResourceHooks } from '../hooks.js'

const userLockTails = new Map<string, Promise<void>>()
const heldUserLocks = new AsyncLocalStorage<Set<string>>()
const nonPostgresPools = new WeakSet<object>()

/**
 * Detects transient/operational database errors (deadlocks, lock timeouts, canceled queries,
 * connection drops) that should NOT permanently mark a PostgreSQL pool as non-PostgreSQL.
 *
 * @param error - The error thrown while attempting `pg_advisory_xact_lock`.
 * @returns `true` if the error looks like a transient Postgres/connection error rather than an unsupported dialect.
 */
function isTransientLockError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { code?: unknown; message?: unknown }
  const code = err.code !== undefined ? String(err.code) : ''
  if (
    code.startsWith('40') ||
    code.startsWith('55') ||
    code.startsWith('57') ||
    code.startsWith('08')
  ) {
    return true
  }
  const message = typeof err.message === 'string' ? err.message : ''
  return /deadlock|lock timeout|canceling statement|terminating connection/i.test(message)
}

/**
 * Serializes `fn` per `userId` using an in-process async mutex.
 *
 * Idle lock entries are deleted as soon as the last queued caller finishes. Re-entrant calls
 * from the same async execution context holding `userId` execute immediately without deadlocking.
 *
 * @param userId - The user identifier to serialize on.
 * @param fn - Async work to execute exclusively for `userId`.
 * @returns What `fn` resolves to.
 */
export async function withUserLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  if (!userId) {
    return fn()
  }

  const currentHeld = heldUserLocks.getStore()
  if (currentHeld?.has(userId)) {
    return fn()
  }

  const prev = userLockTails.get(userId) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(() => gate)
  userLockTails.set(userId, tail)

  await prev

  const nextHeld = new Set(currentHeld)
  nextHeld.add(userId)

  try {
    return await heldUserLocks.run(nextHeld, fn)
  } finally {
    release()
    if (userLockTails.get(userId) === tail) {
      userLockTails.delete(userId)
    }
  }
}

/**
 * Serializes `fn` per `userId` via {@link withUserLock} AND, when a database pool with
 * interactive transactions is bonded, executes `fn` inside `withTransaction(...)` with a
 * best-effort PostgreSQL `pg_advisory_xact_lock(hashtext($1))` acquired inside a savepoint,
 * followed by optional `hooks.acquireUserLock?.(userId)`.
 *
 * When a database transaction is already active (`getActiveTransaction()` is truthy), skips
 * the in-process {@link withUserLock} mutex and executes `fn` directly inside the active
 * transaction so external transactions holding DB locks never AB-BA deadlock against the
 * in-process mutex.
 *
 * Non-PostgreSQL pools (SQLite, MySQL, custom test pools) roll back to the savepoint cleanly
 * and are remembered in a `WeakSet` so the probe runs at most once per pool instance. When no
 * pool is bonded (e.g. unit tests with a mocked `DataStore`), `fn` runs cleanly inside the
 * in-process mutex without throwing.
 *
 * @param userId - The user identifier to serialize and lock on.
 * @param fn - Async work to run atomically under the per-user lock.
 * @param hooks - Optional resolved hooks providing `acquireUserLock` (falls back to global hooks).
 * @returns What `fn` resolves to.
 */
export async function withUserTransactionLock<T>(
  userId: string,
  fn: () => Promise<T>,
  hooks?: Pick<UserResourceHooks, 'acquireUserLock'>,
): Promise<T> {
  if (typeof getActiveTransaction === 'function' && getActiveTransaction()) {
    return fn()
  }

  return withUserLock(userId, async () => {
    let pool: DatabasePool | undefined
    try {
      if (typeof hasPool === 'function' && hasPool() && typeof getPool === 'function') {
        pool = getPool()
      }
    } catch (_error) {
      // Unusable or unbonded pool — fall back to the in-process mutex cleanly.
      pool = undefined
    }

    if (!pool || typeof pool.transaction !== 'function' || typeof withTransaction !== 'function') {
      return fn()
    }

    const activePool = pool
    const acquireUserLock = hooks?.acquireUserLock ?? getUserResourceHooks().acquireUserLock

    return withTransaction(async () => {
      const tx = typeof getActiveTransaction === 'function' ? getActiveTransaction() : undefined
      if (tx && typeof tx.query === 'function' && !nonPostgresPools.has(activePool)) {
        try {
          await tx.query('SAVEPOINT mol_user_lock')
          try {
            await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
              `molecule:user:${userId}`,
            ])
            await tx.query('RELEASE SAVEPOINT mol_user_lock')
          } catch (lockError) {
            try {
              await tx.query('ROLLBACK TO SAVEPOINT mol_user_lock')
              await tx.query('RELEASE SAVEPOINT mol_user_lock')
            } catch (_rollbackError) {
              // Dialect or mock pool does not support SAVEPOINT rollback/release.
            }
            if (isTransientLockError(lockError)) {
              throw lockError
            }
            nonPostgresPools.add(activePool)
          }
        } catch (savepointError) {
          if (isTransientLockError(savepointError)) {
            throw savepointError
          }
          nonPostgresPools.add(activePool)
        }
      }

      if (acquireUserLock) {
        await acquireUserLock(userId)
      }

      return fn()
    })
  })
}
