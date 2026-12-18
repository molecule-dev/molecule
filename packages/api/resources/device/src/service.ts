import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

import { getAnalytics, getLogger } from '@molecule/api-bond'
import {
  create,
  type DatabasePool,
  deleteById,
  deleteMany,
  findById,
  findMany,
  findOne,
  getActiveTransaction,
  getPool,
  hasPool,
  query,
  updateById,
  type WhereCondition,
  withTransaction,
} from '@molecule/api-database'

import { resource } from './resource.js'
import { addDeviceRevokedListener, deviceRevoked } from './revocation.js'
import type { BuiltDeviceService, CreateSessionOptions, DeviceServiceOptions } from './types.js'

const logger = getLogger()
const analytics = getAnalytics()

const { tableName } = resource
const DEFAULT_MAX_DEVICE_NAME_LENGTH = 255
const ADVISORY_LOCK_SAVEPOINT = 'mol_dev_lock'

/**
 * In-process per-user promise chain serializing device creation, eviction, and
 * bulk revocation for the same `userId`. Idle entries are removed once drained.
 */
const userDeviceLocks = new Map<string, Promise<void>>()

/**
 * Tracks user ids currently held by the active async execution context so
 * nested same-context calls to {@link withUserDeviceLock} execute re-entrantly
 * without self-deadlocking.
 */
const heldUserDeviceLocks = new AsyncLocalStorage<Set<string>>()

/**
 * Pools already probed and confirmed not to support PostgreSQL's
 * `pg_advisory_xact_lock`, so non-Postgres engines (SQLite, MySQL, mocks)
 * only pay the savepoint probe once per pool instance.
 */
const poolsWithoutAdvisoryLock = new WeakSet<DatabasePool>()

/**
 * Shared options applied to the default {@link deviceService} singleton via
 * {@link configureDeviceService}.
 */
let defaultServiceOptions: DeviceServiceOptions = {}

/**
 * Returns `true` when the caller is already executing inside an active
 * `@molecule/api-database` transaction.
 *
 * @returns `true` if `getActiveTransaction()` returns a truthy transaction.
 */
function hasActiveTransaction(): boolean {
  return Boolean(typeof getActiveTransaction === 'function' && getActiveTransaction())
}

/**
 * Serializes async work for a single `userId` within the current process so
 * concurrent sign-ins cannot race past `maxDevicesPerUser` even on stores
 * without cross-process advisory locks (SQLite, mock stores). Re-entrant calls
 * from the same async execution context holding `userId` execute immediately
 * without deadlocking.
 *
 * @param userId - Owning user id to serialize on.
 * @param fn - Critical section to run exclusively for `userId`.
 * @returns The resolved value of `fn`.
 */
async function withUserDeviceLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  if (!userId) {
    return fn()
  }

  const currentHeld = heldUserDeviceLocks.getStore()
  if (currentHeld?.has(userId)) {
    return fn()
  }

  const previous = userDeviceLocks.get(userId) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => current)
  userDeviceLocks.set(userId, tail)

  await previous

  const nextHeld = new Set(currentHeld)
  nextHeld.add(userId)

  try {
    return await heldUserDeviceLocks.run(nextHeld, fn)
  } finally {
    release()
    if (userDeviceLocks.get(userId) === tail) {
      userDeviceLocks.delete(userId)
    }
  }
}

/**
 * Determines whether a top-level operation should open an interactive database
 * transaction via `withTransaction`.
 *
 * @param opts - Active device service options.
 * @returns `true` when transactions are enabled and supported by the bonded pool
 *   (or a transaction is already active).
 */
function canUseTransaction(opts: DeviceServiceOptions): boolean {
  if (opts.transaction === false) return false
  if (hasActiveTransaction()) return true
  return hasPool() && typeof getPool().transaction === 'function'
}

/**
 * Resolves the PostgreSQL advisory lock key for `userId`. Defaults to
 * `molecule:user:<userId>` so device session mutations align with
 * `@molecule/api-resource-user`'s `withUserTransactionLock`.
 *
 * @param userId - Owning user id.
 * @param opts - Active device service options.
 * @returns Advisory lock key string passed to `hashtext($1)`.
 */
function resolveAdvisoryLockKey(userId: string, opts: DeviceServiceOptions): string {
  return opts.advisoryLockKey ? opts.advisoryLockKey(userId) : `molecule:user:${userId}`
}

/**
 * Best-effort acquires a PostgreSQL transaction-scoped advisory lock keyed on
 * `molecule:user:<userId>` (or `opts.advisoryLockKey(userId)`). Wrapped in a
 * SQL `SAVEPOINT` so engines without `pg_advisory_xact_lock` (SQLite, MySQL)
 * roll back only the probe without aborting the enclosing transaction, and are
 * cached in a `WeakSet` so the probe runs at most once per pool.
 *
 * @param userId - Owning user id whose device mutations should be serialized.
 * @param opts - Active device service options.
 */
async function tryAcquireAdvisoryLock(userId: string, opts: DeviceServiceOptions): Promise<void> {
  if (!hasPool()) return
  const pool = getPool()
  if (poolsWithoutAdvisoryLock.has(pool)) return
  if (typeof pool.query !== 'function') {
    poolsWithoutAdvisoryLock.add(pool)
    return
  }

  const lockKey = resolveAdvisoryLockKey(userId, opts)
  let savepointCreated = false
  try {
    await query(`SAVEPOINT ${ADVISORY_LOCK_SAVEPOINT}`)
    savepointCreated = true
    await query('SELECT pg_advisory_xact_lock(hashtext($1))', [lockKey])
    await query(`RELEASE SAVEPOINT ${ADVISORY_LOCK_SAVEPOINT}`)
  } catch (error) {
    if (savepointCreated) {
      try {
        await query(`ROLLBACK TO SAVEPOINT ${ADVISORY_LOCK_SAVEPOINT}`)
        await query(`RELEASE SAVEPOINT ${ADVISORY_LOCK_SAVEPOINT}`)
      } catch (_error) {
        // Best-effort savepoint cleanup when the connection or engine cannot roll back the probe.
      }
    }
    const message = error instanceof Error ? error.message : String(error)
    const isTransient = /timeout|deadlock|connection|terminated|closed|reset|ECONN/i.test(message)
    if (!isTransient) {
      poolsWithoutAdvisoryLock.add(pool)
    }
  }
}

/**
 * Validates numeric bounds on {@link DeviceServiceOptions}.
 *
 * @param options - Options to validate.
 * @throws {RangeError} When `maxDevicesPerUser` or `maxDeviceNameLength` is not a positive safe integer.
 */
function validateDeviceServiceOptions(options: DeviceServiceOptions): void {
  if (
    options.maxDevicesPerUser !== undefined &&
    (!Number.isSafeInteger(options.maxDevicesPerUser) || options.maxDevicesPerUser < 1)
  ) {
    throw new RangeError('maxDevicesPerUser must be a positive safe integer')
  }
  if (
    options.maxDeviceNameLength !== undefined &&
    (!Number.isSafeInteger(options.maxDeviceNameLength) || options.maxDeviceNameLength < 1)
  ) {
    throw new RangeError('maxDeviceNameLength must be a positive safe integer')
  }
}

/**
 * Configures options (such as `maxDevicesPerUser`, `alwaysCreate`, `transaction`,
 * `advisoryLock`, `beforeCreateSession`, or `onDevicesEvicted`) for the default
 * {@link deviceService} singleton.
 *
 * Prefer this or {@link createDeviceService} over spreading `deviceService` and
 * overriding only `createOrUpdate`: auth sign-in uses `createSession`, so a
 * partial spread override of `createOrUpdate` alone will not run on login.
 *
 * @param options - Options to merge into the default device service.
 */
export function configureDeviceService(options: DeviceServiceOptions): void {
  validateDeviceServiceOptions(options)
  defaultServiceOptions = { ...defaultServiceOptions, ...options }
}

/**
 * Builds a {@link BuiltDeviceService} backed by `@molecule/api-database`,
 * optionally enforcing per-user device caps, transactional locking, and session
 * creation / eviction hooks.
 *
 * @param optionsOrGetter - Static options or a getter returning live options.
 * @returns A {@link BuiltDeviceService} implementation.
 */
function buildDeviceService(
  optionsOrGetter: DeviceServiceOptions | (() => DeviceServiceOptions),
): BuiltDeviceService {
  const getOptions = typeof optionsOrGetter === 'function' ? optionsOrGetter : () => optionsOrGetter

  const evictOverflowRows = async (
    userId: string,
    maxDevicesPerUser: number,
  ): Promise<string[]> => {
    const existing = await findMany<{ id: string }>(tableName, {
      where: [{ field: 'userId', operator: '=', value: userId }],
      orderBy: [
        { field: 'updatedAt', direction: 'asc' },
        { field: 'createdAt', direction: 'asc' },
        { field: 'id', direction: 'asc' },
      ],
    })
    const overflow = existing.length - (maxDevicesPerUser - 1)
    if (overflow <= 0) return []
    const evictedIds: string[] = []
    for (const row of existing.slice(0, overflow)) {
      await deleteById(tableName, row.id)
      evictedIds.push(row.id)
    }
    return evictedIds
  }

  const insertDeviceRowInTx = async (
    userId: string,
    deviceName: string,
    opts: DeviceServiceOptions,
  ): Promise<{ deviceId: string; evictedIds: string[] }> => {
    const evictedIds =
      opts.maxDevicesPerUser !== undefined
        ? await evictOverflowRows(userId, opts.maxDevicesPerUser)
        : []
    const deviceId = randomUUID()
    const now = new Date().toISOString()

    await create(tableName, {
      id: deviceId,
      createdAt: now,
      updatedAt: now,
      userId,
      name: deviceName,
    })

    return { deviceId, evictedIds }
  }

  const notifySessionCreated = async (
    userId: string,
    deviceId: string,
    evictedIds: string[],
  ): Promise<void> => {
    for (const id of evictedIds) {
      deviceRevoked(id)
    }
    const { onDevicesEvicted } = getOptions()
    if (onDevicesEvicted && evictedIds.length > 0) {
      try {
        await onDevicesEvicted(userId, evictedIds)
      } catch (error) {
        logger.error(error)
      }
    }
    analytics
      .track({ name: 'device.registered', userId, properties: { deviceId } })
      .catch((error) => {
        logger.debug('device.registered analytics track failed', { error, userId, deviceId })
      })
  }

  const invokeBeforeCreateSession = async (
    opts: DeviceServiceOptions,
    userId: string,
    safeName: string,
    options?: CreateSessionOptions,
  ): Promise<void> => {
    if (!opts.beforeCreateSession) return
    if (options?.context !== undefined) {
      await opts.beforeCreateSession(userId, safeName, options.context)
    } else {
      await opts.beforeCreateSession(userId, safeName)
    }
  }

  const runCreateSession = async (
    userId: string,
    deviceName: string,
    options?: CreateSessionOptions,
  ): Promise<string | null> => {
    const opts = getOptions()
    const maxLen = opts.maxDeviceNameLength ?? DEFAULT_MAX_DEVICE_NAME_LENGTH
    const safeName = deviceName.slice(0, maxLen)
    let beforeHookError: { error: unknown } | undefined
    const inActiveTx = hasActiveTransaction()
    try {
      const execute = async (): Promise<{ deviceId: string; evictedIds: string[] }> => {
        const useTx = !inActiveTx && canUseTransaction(opts)
        const run = async (): Promise<{ deviceId: string; evictedIds: string[] }> => {
          if (useTx && opts.advisoryLock !== false) {
            await tryAcquireAdvisoryLock(userId, opts)
          }
          if (opts.beforeCreateSession) {
            try {
              await invokeBeforeCreateSession(opts, userId, safeName, options)
            } catch (error) {
              beforeHookError = { error }
              throw error
            }
          }
          return insertDeviceRowInTx(userId, safeName, opts)
        }
        return useTx ? withTransaction(run) : run()
      }

      // Skip the in-process mutex when the caller already holds an active DB
      // transaction (and potentially DB row locks): acquiring JS lock -> DB lock
      // on one caller while another holds DB lock -> JS lock creates an AB-BA deadlock.
      const outcome = inActiveTx ? await execute() : await withUserDeviceLock(userId, execute)

      await notifySessionCreated(userId, outcome.deviceId, outcome.evictedIds)
      return outcome.deviceId
    } catch (error) {
      if (beforeHookError) {
        throw error
      }
      logger.error(error)
      return null
    }
  }

  const deleteMatchingReturningIds = async (
    userId: string,
    where: WhereCondition[],
  ): Promise<string[]> => {
    const opts = getOptions()
    const inActiveTx = hasActiveTransaction()
    try {
      const execute = async (): Promise<string[]> => {
        const useTx = !inActiveTx && canUseTransaction(opts)
        const run = async (): Promise<string[]> => {
          if (useTx && opts.advisoryLock !== false) {
            await tryAcquireAdvisoryLock(userId, opts)
          }
          const rows = await findMany<{ id: string }>(tableName, { where })
          const ids = Array.isArray(rows) ? rows.map((row) => row.id) : []
          await deleteMany(tableName, where)
          return ids
        }
        return useTx ? withTransaction(run) : run()
      }

      const deletedIds = inActiveTx ? await execute() : await withUserDeviceLock(userId, execute)
      deviceRevoked(null)
      return deletedIds
    } catch (error) {
      logger.error(error)
      return []
    }
  }

  const service: BuiltDeviceService = {
    async createOrUpdate(
      userId: string,
      deviceName: string,
      options?: CreateSessionOptions,
    ): Promise<string | null> {
      const opts = getOptions()
      if (opts.alwaysCreate) {
        return runCreateSession(userId, deviceName, options)
      }
      const maxLen = opts.maxDeviceNameLength ?? DEFAULT_MAX_DEVICE_NAME_LENGTH
      const safeName = deviceName.slice(0, maxLen)
      let beforeHookError: { error: unknown } | undefined
      const inActiveTx = hasActiveTransaction()
      try {
        const execute = async (): Promise<{
          deviceId: string
          created: boolean
          evictedIds: string[]
        }> => {
          const useTx = !inActiveTx && canUseTransaction(opts)
          const run = async (): Promise<{
            deviceId: string
            created: boolean
            evictedIds: string[]
          }> => {
            if (useTx && opts.advisoryLock !== false) {
              await tryAcquireAdvisoryLock(userId, opts)
            }
            const existingDevice = await findOne<{ id: string }>(tableName, [
              { field: 'userId', operator: '=', value: userId },
              { field: 'name', operator: '=', value: safeName },
            ])
            if (existingDevice) {
              await updateById(tableName, existingDevice.id, {
                updatedAt: new Date().toISOString(),
              })
              return { deviceId: existingDevice.id, created: false, evictedIds: [] }
            }
            if (opts.beforeCreateSession) {
              try {
                await invokeBeforeCreateSession(opts, userId, safeName, options)
              } catch (error) {
                beforeHookError = { error }
                throw error
              }
            }
            const { deviceId, evictedIds } = await insertDeviceRowInTx(userId, safeName, opts)
            return { deviceId, created: true, evictedIds }
          }
          return useTx ? withTransaction(run) : run()
        }

        const outcome = inActiveTx ? await execute() : await withUserDeviceLock(userId, execute)

        if (outcome.created) {
          await notifySessionCreated(userId, outcome.deviceId, outcome.evictedIds)
        }
        return outcome.deviceId
      } catch (error) {
        if (beforeHookError) {
          throw error
        }
        logger.error(error)
        return null
      }
    },

    async createSession(
      userId: string,
      deviceName: string,
      options?: CreateSessionOptions,
    ): Promise<string | null> {
      return runCreateSession(userId, deviceName, options)
    },

    async updateLastSeen(deviceId: string): Promise<void> {
      try {
        await updateById(tableName, deviceId, { updatedAt: new Date().toISOString() })
      } catch (error) {
        logger.error(error)
      }
    },

    async exists(deviceId: string): Promise<boolean> {
      // Re-throw on infra failure so the caller (session authorization) can
      // distinguish a transient DB error (fail-open) from a definitive "device
      // was revoked" (a row that genuinely isn't there → returns false).
      const device = await findById<{ id: string }>(tableName, deviceId)
      return Boolean(device)
    },

    async delete(deviceId: string): Promise<void> {
      try {
        await deleteById(tableName, deviceId)
        deviceRevoked(deviceId)
      } catch (error) {
        logger.error(error)
      }
    },

    async deleteByUserId(userId: string): Promise<void> {
      await service.deleteByUserIdReturningIds(userId)
    },

    async deleteOthersByUserId(userId: string, keepDeviceId: string): Promise<void> {
      await service.deleteOthersByUserIdReturningIds(userId, keepDeviceId)
    },

    async deleteByUserIdReturningIds(userId: string): Promise<string[]> {
      return deleteMatchingReturningIds(userId, [{ field: 'userId', operator: '=', value: userId }])
    },

    async deleteOthersByUserIdReturningIds(
      userId: string,
      keepDeviceId: string,
    ): Promise<string[]> {
      return deleteMatchingReturningIds(userId, [
        { field: 'userId', operator: '=', value: userId },
        { field: 'id', operator: '!=', value: keepDeviceId },
      ])
    },

    onRevoked(listener: (deviceId: string | null) => void): () => void {
      return addDeviceRevokedListener(listener)
    },

    async getWithPushSubscription(
      userId: string,
    ): Promise<Array<{ id: string; pushPlatform: string; pushSubscription: unknown }>> {
      try {
        return await findMany<{ id: string; pushPlatform: string; pushSubscription: unknown }>(
          tableName,
          {
            where: [
              { field: 'userId', operator: '=', value: userId },
              { field: 'hasPushSubscription', operator: '=', value: true },
            ],
          },
        )
      } catch (error) {
        logger.error(error)
        return []
      }
    },
  }

  return service
}

/**
 * Creates a standalone {@link BuiltDeviceService} configured with the given
 * options (for example, `maxDevicesPerUser`, `alwaysCreate`, `transaction`,
 * `advisoryLock`, `beforeCreateSession`, or `onDevicesEvicted`).
 *
 * @param options - Per-instance device service configuration.
 * @returns A configured {@link BuiltDeviceService}.
 */
export function createDeviceService(options: DeviceServiceOptions = {}): BuiltDeviceService {
  validateDeviceServiceOptions(options)
  return buildDeviceService(options)
}

/**
 * Default {@link BuiltDeviceService} implementation for the bond system.
 *
 * Provides device CRUD operations that other resources
 * can use through `get('device')` / `require('device')`.
 */
export const deviceService: BuiltDeviceService = buildDeviceService(() => defaultServiceOptions)
