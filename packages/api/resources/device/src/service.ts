import { randomUUID } from 'node:crypto'

import { getAnalytics, getLogger } from '@molecule/api-bond'
import {
  create,
  deleteById,
  deleteMany,
  findById,
  findMany,
  findOne,
  updateById,
} from '@molecule/api-database'
const logger = getLogger()
const analytics = getAnalytics()
import { resource } from './resource.js'
import { addDeviceRevokedListener, deviceRevoked } from './revocation.js'
import type { DeviceService, DeviceServiceOptions } from './types.js'

const { tableName } = resource
const DEFAULT_MAX_DEVICE_NAME_LENGTH = 255

/**
 * Shared options applied to the default {@link deviceService} singleton via
 * {@link configureDeviceService}.
 */
let defaultServiceOptions: DeviceServiceOptions = {}

/**
 * Configures options (such as `maxDevicesPerUser`, `beforeCreateSession`, or
 * `onDevicesEvicted`) for the default {@link deviceService} singleton.
 *
 * Prefer this or {@link createDeviceService} over spreading `deviceService` and
 * overriding only `createOrUpdate`: auth sign-in uses `createSession`, so a
 * partial spread override of `createOrUpdate` alone will not run on login.
 *
 * @param options - Options to merge into the default device service.
 */
export function configureDeviceService(options: DeviceServiceOptions): void {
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
  defaultServiceOptions = { ...defaultServiceOptions, ...options }
}

/**
 * Builds a {@link DeviceService} backed by `@molecule/api-database`, optionally
 * enforcing per-user device caps and session creation / eviction hooks.
 *
 * @param optionsOrGetter - Static options or a getter returning live options.
 * @returns A {@link DeviceService} implementation.
 */
function buildDeviceService(
  optionsOrGetter: DeviceServiceOptions | (() => DeviceServiceOptions),
): DeviceService {
  const getOptions = typeof optionsOrGetter === 'function' ? optionsOrGetter : () => optionsOrGetter

  const evictOverflow = async (userId: string, maxDevicesPerUser: number): Promise<void> => {
    const existing = await findMany<{ id: string }>(tableName, {
      where: [{ field: 'userId', operator: '=', value: userId }],
      orderBy: [
        { field: 'updatedAt', direction: 'asc' },
        { field: 'createdAt', direction: 'asc' },
        { field: 'id', direction: 'asc' },
      ],
    })
    const overflow = existing.length - (maxDevicesPerUser - 1)
    if (overflow <= 0) return
    const evictedIds: string[] = []
    for (const row of existing.slice(0, overflow)) {
      await deleteById(tableName, row.id)
      deviceRevoked(row.id)
      evictedIds.push(row.id)
    }
    const { onDevicesEvicted } = getOptions()
    if (onDevicesEvicted && evictedIds.length > 0) {
      try {
        await onDevicesEvicted(userId, evictedIds)
      } catch (error) {
        logger.error(error)
      }
    }
  }

  const insertDeviceRow = async (userId: string, rawDeviceName: string): Promise<string> => {
    const opts = getOptions()
    const maxLen = opts.maxDeviceNameLength ?? DEFAULT_MAX_DEVICE_NAME_LENGTH
    const deviceName = rawDeviceName.slice(0, maxLen)
    if (opts.maxDevicesPerUser !== undefined) {
      await evictOverflow(userId, opts.maxDevicesPerUser)
    }
    const deviceId = randomUUID()
    const now = new Date().toISOString()

    await create(tableName, {
      id: deviceId,
      createdAt: now,
      updatedAt: now,
      userId,
      name: deviceName,
    })

    analytics
      .track({ name: 'device.registered', userId, properties: { deviceId } })
      .catch((error) => {
        logger.debug('device.registered analytics track failed', { error, userId, deviceId })
      })
    return deviceId
  }

  return {
    async createOrUpdate(userId: string, deviceName: string): Promise<string | null> {
      const opts = getOptions()
      const maxLen = opts.maxDeviceNameLength ?? DEFAULT_MAX_DEVICE_NAME_LENGTH
      const safeName = deviceName.slice(0, maxLen)
      let existingDevice: { id: string } | null
      try {
        existingDevice = await findOne<{ id: string }>(tableName, [
          { field: 'userId', operator: '=', value: userId },
          { field: 'name', operator: '=', value: safeName },
        ])
      } catch (error) {
        logger.error(error)
        return null
      }

      if (existingDevice) {
        try {
          await updateById(tableName, existingDevice.id, { updatedAt: new Date().toISOString() })
          return existingDevice.id
        } catch (error) {
          logger.error(error)
          return null
        }
      }

      if (opts.beforeCreateSession) {
        await opts.beforeCreateSession(userId, safeName)
      }
      try {
        return await insertDeviceRow(userId, safeName)
      } catch (error) {
        logger.error(error)
        return null
      }
    },

    async createSession(userId: string, deviceName: string): Promise<string | null> {
      const opts = getOptions()
      const maxLen = opts.maxDeviceNameLength ?? DEFAULT_MAX_DEVICE_NAME_LENGTH
      const safeName = deviceName.slice(0, maxLen)
      if (opts.beforeCreateSession) {
        await opts.beforeCreateSession(userId, safeName)
      }
      try {
        return await insertDeviceRow(userId, safeName)
      } catch (error) {
        logger.error(error)
        return null
      }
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
      try {
        await deleteMany(tableName, [{ field: 'userId', operator: '=', value: userId }])
        deviceRevoked(null)
      } catch (error) {
        logger.error(error)
      }
    },

    async deleteOthersByUserId(userId: string, keepDeviceId: string): Promise<void> {
      try {
        await deleteMany(tableName, [
          { field: 'userId', operator: '=', value: userId },
          { field: 'id', operator: '!=', value: keepDeviceId },
        ])
        deviceRevoked(null)
      } catch (error) {
        logger.error(error)
      }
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
}

/**
 * Creates a standalone {@link DeviceService} configured with the given options
 * (for example, `maxDevicesPerUser`, `beforeCreateSession`, or `onDevicesEvicted`).
 *
 * @param options - Per-instance device service configuration.
 * @returns A configured {@link DeviceService}.
 */
export function createDeviceService(options: DeviceServiceOptions = {}): DeviceService {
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
  return buildDeviceService(options)
}

/**
 * DeviceService implementation for the bond system.
 *
 * Provides device CRUD operations that other resources
 * can use through `get('device')` / `require('device')`.
 */
export const deviceService: DeviceService = buildDeviceService(() => defaultServiceOptions)
