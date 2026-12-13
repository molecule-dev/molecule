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
import type { DeviceService } from './types.js'

const { tableName } = resource

/**
 * DeviceService implementation for the bond system.
 *
 * Provides device CRUD operations that other resources
 * can use through `get('device')` / `require('device')`.
 */
export const deviceService: DeviceService = {
  async createOrUpdate(userId: string, deviceName: string): Promise<string | null> {
    try {
      const existingDevice = await findOne<{ id: string }>(tableName, [
        { field: 'userId', operator: '=', value: userId },
        { field: 'name', operator: '=', value: deviceName },
      ])

      if (existingDevice) {
        await updateById(tableName, existingDevice.id, { updatedAt: new Date().toISOString() })

        return existingDevice.id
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
    } catch (error) {
      logger.error(error)
      return null
    }
  },

  async createSession(userId: string, deviceName: string): Promise<string | null> {
    try {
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
