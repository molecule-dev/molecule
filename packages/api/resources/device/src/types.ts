/**
 * Device type definitions.
 *
 * Types are inferred from Zod schemas in schema.ts.
 *
 * @module
 */

import type * as resourceTypes from '@molecule/api-resource/types'

// Re-export all types from schema
export type {
  APNPushSubscription,
  CreateProps,
  FCMPushSubscription,
  Props,
  PushProps,
  PushSubscription,
  UpdateProps,
} from './schema.js'

/**
 * An object describing the `device` resource.
 */
export type Resource<T = unknown> = resourceTypes.Resource<T>

/**
 * Configuration options for {@link createDeviceService} / {@link configureDeviceService}.
 */
export interface DeviceServiceOptions {
  /**
   * Maximum number of concurrent device rows retained per user. When set to a
   * positive integer, creating a new device row evicts the user's oldest device
   * rows (ordered by `updatedAt ASC, createdAt ASC, id ASC`) so total rows
   * stay at or below this cap, firing revocation notifications for each
   * evicted device id.
   */
  maxDevicesPerUser?: number

  /**
   * Maximum character length for stored `deviceName` labels (truncated safely
   * before insert).
   *
   * @defaultValue `255`
   */
  maxDeviceNameLength?: number

  /**
   * Optional hook invoked right before a new session device row is inserted by
   * `createSession` (or a new row by `createOrUpdate`). Throw to abort device
   * creation (for example, if credentials changed concurrently).
   */
  beforeCreateSession?: (userId: string, deviceName: string) => void | Promise<void>

  /**
   * Optional callback invoked after oldest device rows are evicted to enforce
   * `maxDevicesPerUser` (e.g. to broadcast `device.revoked` realtime events).
   */
  onDevicesEvicted?: (userId: string, deviceIds: string[]) => void | Promise<void>
}

/**
 * DeviceService interface for the bond system.
 *
 * Provides device CRUD operations that other resources
 * can use through `get<DeviceService>('device')`.
 */
export interface DeviceService {
  createOrUpdate(userId: string, deviceName: string): Promise<string | null>
  /**
   * Always creates a brand-new device row with a fresh UUID for a new session,
   * even if the user already has another session with the same `deviceName`
   * (e.g. `"Chrome on macOS"`). Prevents distinct logins from aliasing to the
   * same `deviceId`, which would otherwise defeat password-change session
   * revocation (`deleteOthersByUserId`) and hide concurrent sessions.
   *
   * Optional on the interface for compatibility with custom device services
   * predating this method; callers fall back to {@link createOrUpdate} when absent.
   *
   * @param userId - Owning user id.
   * @param deviceName - Display label for the session's device row.
   * @returns The newly minted device id string, or `null` on failure.
   */
  createSession?(userId: string, deviceName: string): Promise<string | null>
  updateLastSeen(deviceId: string): Promise<void>
  deleteByUserId(userId: string): Promise<void>
  /**
   * Delete every device row owned by `userId` EXCEPT `keepDeviceId` — the session
   * making the current request. Used by a password change: every other device is
   * revoked, while the token the caller is holding stays valid. Optional so a
   * custom device service that predates this method keeps compiling; the caller
   * falls back to {@link deleteByUserId} when it is absent.
   * @param userId - The user whose other devices should be removed.
   * @param keepDeviceId - The device id to keep (the caller's own session).
   */
  deleteOthersByUserId?(userId: string, keepDeviceId: string): Promise<void>
  /**
   * Whether a device row still exists. Used by the user resource's session
   * authorization to enforce server-side revocation: a deleted device (logout,
   * remote device removal, password-reset invalidation) makes this return
   * `false`, so the JWT bound to it is rejected for every copy of the token.
   * @param deviceId - The device id to check.
   * @returns `true` if the device exists, `false` if it was deleted/never existed.
   */
  exists(deviceId: string): Promise<boolean>
  /**
   * Delete a single device row by id, terminating that session. Used by the
   * logout handler and remote device-revocation route. Combined with the
   * `exists`-based revocation check in session authorization, this makes a
   * logout effective for every copy of the device's JWT.
   * @param deviceId - The device id to delete.
   */
  delete(deviceId: string): Promise<void>
  /**
   * Subscribe to revocations: the listener is called after a device is deleted, with its id, or
   * with `null` when several went at once (a user's devices on a password reset). Session
   * authorization subscribes to drop its short-lived "device exists" cache, so a logout or a
   * remote revocation refuses the token on its very next request. Optional so a custom device
   * service without it keeps compiling; revocation then waits for that cache to expire.
   * @param listener - Called after each revocation.
   * @returns A function that removes the subscription.
   */
  onRevoked?(listener: (deviceId: string | null) => void): () => void
  getWithPushSubscription(
    userId: string,
  ): Promise<Array<{ id: string; pushPlatform: string; pushSubscription: unknown }>>
}
