/**
 * Shared helpers for password-policy validation and session revocation hook dispatch
 * across user handlers (`create`, `updatePassword`, `resetPassword`, `verifyTwoFactor`, `del`).
 *
 * @module
 */

import { get, getLogger } from '@molecule/api-bond'
import { t } from '@molecule/api-i18n'
import type { DeviceService } from '@molecule/api-resource-device'

import type {
  PasswordValidationContext,
  SessionsRevokedEvent,
  UserResourceHooks,
} from '../hooks.js'

const logger = getLogger()

type ExtendedDeviceService = Partial<DeviceService> & {
  deleteByUserIdReturningIds?: (userId: string) => Promise<string[]>
  deleteOthersByUserIdReturningIds?: (userId: string, keepDeviceId: string) => Promise<string[]>
}

/**
 * Runs `hooks.validatePassword` if configured and returns a ready-to-send 400 response when
 * rejected, or `null` when accepted (or no hook is configured).
 *
 * @param hooks - Effective resolved hooks for this request.
 * @param password - Candidate plaintext password (already verified to satisfy length bounds).
 * @param context - Action and optional partial user props.
 * @returns A 400 handler result on policy rejection, or `null` when valid.
 */
export async function runPasswordPolicyHook(
  hooks: UserResourceHooks,
  password: string,
  context: PasswordValidationContext,
): Promise<{ statusCode: 400; body: { error: string; errorKey: string } } | null> {
  if (!hooks.validatePassword) return null

  const result = await hooks.validatePassword(password, context)
  if (result && result.valid === false) {
    return {
      statusCode: 400,
      body: {
        error:
          result.error ??
          t('user.error.passwordPolicy', undefined, {
            defaultValue: 'Password does not meet security requirements.',
          }),
        errorKey: result.errorKey ?? 'user.error.passwordPolicy',
      },
    }
  }

  return null
}

/**
 * Revokes a user's device rows via the bonded `DeviceService`, preserving `keepDeviceId`
 * when supplied and supported. Prefers `deleteByUserIdReturningIds` /
 * `deleteOthersByUserIdReturningIds` (duck-typed safely for backwards compatibility with
 * older `DeviceService` bonds) and returns the deleted device ids or `null` when unavailable.
 *
 * @param userId - Owning user id.
 * @param keepDeviceId - Optional current session device id to keep alive.
 * @returns Array of revoked device ids when returned by the bond, otherwise `null`.
 */
export async function revokeUserDevices(
  userId: string,
  keepDeviceId?: string,
): Promise<string[] | null> {
  const deviceService = get<ExtendedDeviceService>('device')
  if (!deviceService) return null

  if (keepDeviceId) {
    if (typeof deviceService.deleteOthersByUserIdReturningIds === 'function') {
      const ids = await deviceService.deleteOthersByUserIdReturningIds(userId, keepDeviceId)
      return Array.isArray(ids) ? ids : null
    }
    if (typeof deviceService.deleteOthersByUserId === 'function') {
      await deviceService.deleteOthersByUserId(userId, keepDeviceId)
      return null
    }
  }

  if (typeof deviceService.deleteByUserIdReturningIds === 'function') {
    const ids = await deviceService.deleteByUserIdReturningIds(userId)
    return Array.isArray(ids) ? ids : null
  }

  if (typeof deviceService.deleteByUserId === 'function') {
    await deviceService.deleteByUserId(userId)
    return null
  }

  return null
}

/**
 * Fires `hooks.onSessionsRevoked` after database commit and cache eviction. Any error
 * thrown by the hook is logged and swallowed so it never masks a completed mutation.
 *
 * @param hooks - Effective resolved hooks for this request.
 * @param event - Revocation event details.
 */
export async function notifySessionsRevoked(
  hooks: UserResourceHooks,
  event: SessionsRevokedEvent,
): Promise<void> {
  if (!hooks.onSessionsRevoked) return
  try {
    await hooks.onSessionsRevoked(event)
  } catch (error) {
    logger.warn('onSessionsRevoked hook failed', {
      userId: event.userId,
      reason: event.reason,
      error,
    })
  }
}
