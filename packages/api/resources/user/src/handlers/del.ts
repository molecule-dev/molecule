import { get, getAnalytics, getLogger } from '@molecule/api-bond'
import { deleteById } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import type { PaymentRecordService } from '@molecule/api-payments'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import {
  getAuthCookieName,
  getAuthCookieOptions,
  invalidateAllDeviceExistsCache,
} from '../authorization.js'
import { resolveUserResourceHooks } from '../hooks.js'
import type * as types from '../types.js'
import { notifySessionsRevoked, revokeUserDevices } from '../utilities/sessionRevocation.js'
import { withUserTransactionLock } from '../utilities/userLock.js'
import {
  verifyUserTwoFactor,
  type VerifyUserTwoFactorInput,
} from '../utilities/verifyUserTwoFactor.js'

const analytics = getAnalytics()
const logger = getLogger()

/**
 * Deletes a user and their associated data. Deletes the user row FIRST, then
 * the secrets, the devices (via the bonded DeviceService) and the payment
 * records (via the bonded PaymentRecordService).
 *
 * Applications with polymorphic comment threads can install the delete triggers
 * shipped in `@molecule/api-resource-comment/sql/<dialect>/`. Those triggers run
 * with the row delete, including when it cascades to articles.
 *
 * The row goes first so that a failed delete changes nothing: deleting the
 * secrets first meant a row delete that then failed left an account with no
 * password hash — no password sign-in, and a retried delete that no longer
 * asks for one. When the row delete fails nothing else has been touched; when
 * it succeeds, a failure in the clean-up after it leaves records that belong
 * to no account (logged), never an account without its password.
 * @param resource - The user resource configuration (name, tableName, schema).
 * @param resource.name - The resource name.
 * @param resource.tableName - The database table name for users.
 * @param resource.schema - Optional. Ignored — deletion does not validate props.
 * @returns A request handler that responds with `{ statusCode: 200, body: { props: { id } } }` on success.
 */
export const del = ({
  name: _name,
  tableName,
  schema: _schema,
  hooks: resourceHooks,
}: types.HandlerResource) => {
  return async (req: MoleculeRequest, res?: MoleculeResponse) => {
    try {
      const id = req.params.id as string
      const hooks = resolveUserResourceHooks(resourceHooks)

      let revokedDeviceIds: string[] | null = null

      if (hooks.requireTwoFactorOnDelete) {
        const twoFactorInput = (
          req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}
        ) as VerifyUserTwoFactorInput

        const txOutcome = await withUserTransactionLock(
          id,
          async () => {
            const verification = await verifyUserTwoFactor(id, twoFactorInput, {
              tableName,
              hooks,
            })

            if (!verification.verified) {
              if (verification.reason === 'not_found') {
                return {
                  ok: false as const,
                  response: {
                    statusCode: 404,
                    body: { error: t('user.error.notFound'), errorKey: 'user.error.notFound' },
                  },
                }
              }
              if (verification.reason === 'rate_limited') {
                return {
                  ok: false as const,
                  response: {
                    statusCode: 429,
                    ...(verification.retryAfter !== undefined
                      ? { headers: { 'Retry-After': String(verification.retryAfter) } }
                      : {}),
                    body: {
                      error: t('user.error.tooManyAttempts', undefined, {
                        defaultValue: 'Too many failed attempts. Try again later.',
                      }),
                      errorKey: 'user.error.tooManyAttempts',
                    },
                  },
                }
              }
              if (verification.reason === 'missing_code') {
                return {
                  ok: false as const,
                  response: {
                    statusCode: 403,
                    body: {
                      error: t('user.error.twoFactorRequired', undefined, {
                        defaultValue: 'A two-factor code is required.',
                      }),
                      errorKey: 'user.error.twoFactorRequired',
                      twoFactorRequired: true,
                    },
                  },
                }
              }
              if (verification.reason === 'unavailable') {
                return {
                  ok: false as const,
                  response: {
                    statusCode: 500,
                    body: {
                      error: t('user.error.twoFactorVerificationUnavailable'),
                      errorKey: 'user.error.twoFactorVerificationUnavailable',
                    },
                  },
                }
              }
              return {
                ok: false as const,
                response: {
                  statusCode: 403,
                  body: {
                    error: t('user.error.invalidTwoFactorToken'),
                    errorKey: 'user.error.invalidTwoFactorToken',
                  },
                },
              }
            }

            // Delete the user row first — see the note above.
            const result = await deleteById(tableName, id)

            if (!result?.affected) {
              return {
                ok: false as const,
                response: {
                  statusCode: 404,
                  body: { error: t('user.error.notFound'), errorKey: 'user.error.notFound' },
                },
              }
            }

            // Delete secrets.
            await deleteById(`${tableName}Secrets`, id).catch((err) => {
              logger.warn('Failed to delete user secrets', { userId: id, error: err })
            })

            // Delete devices via bond inside the transaction.
            let deletedIds: string[] | null = null
            try {
              deletedIds = await revokeUserDevices(id)
            } catch (err) {
              logger.warn('Failed to delete user devices', { userId: id, error: err })
            }

            return { ok: true as const, revokedDeviceIds: deletedIds }
          },
          hooks,
        )

        if (!txOutcome.ok) {
          return txOutcome.response
        }
        revokedDeviceIds = txOutcome.revokedDeviceIds
      } else {
        // Delete the user row first — see the note above.
        const result = await deleteById(tableName, id)

        if (!result?.affected) {
          return {
            statusCode: 404,
            body: { error: t('user.error.notFound'), errorKey: 'user.error.notFound' },
          }
        }

        // Delete secrets.
        await deleteById(`${tableName}Secrets`, id).catch((err) => {
          logger.warn('Failed to delete user secrets', { userId: id, error: err })
        })

        // Delete devices via bond, then evict this process's positive
        // device-exists cache so any in-flight token for a just-deleted device is
        // rejected on its very next request (immediate in-process revocation).
        // Evicted even if the bond call fails: the user row is already gone.
        try {
          revokedDeviceIds = await revokeUserDevices(id)
        } catch (err) {
          logger.warn('Failed to delete user devices', { userId: id, error: err })
        }
      }

      invalidateAllDeviceExistsCache()

      await notifySessionsRevoked(hooks, {
        userId: id,
        deviceIds: revokedDeviceIds,
        reason: 'account_deleted',
      })

      // Delete payments via bond.
      await Promise.resolve(get<PaymentRecordService>('paymentRecords')?.deleteByUserId(id)).catch(
        (err) => {
          logger.warn('Failed to delete user payment records', { userId: id, error: err })
        },
      )

      // Clear credential cookies and strip any same-response refreshed Authorization
      // header when the user deleted their own account (matching `handlers.logout`).
      if (res) {
        const clearCookie = res.clearCookie?.bind(res)
        if (clearCookie) {
          const cookieOptions = getAuthCookieOptions()
          const clear = (base: string): void => {
            clearCookie(getAuthCookieName(base), { ...cookieOptions })
            clearCookie(base, { path: '/' })
          }
          clear('token')
          clear('sessionId')
          clearCookie('mol_auth', { ...cookieOptions })
        }
        res.removeHeader?.('Authorization')
      }

      analytics.track({ name: 'user.deleted', userId: id }).catch((error) => {
        logger.debug('user.deleted analytics track failed', { error, userId: id })
      })

      return { statusCode: 200, body: { props: { id } } }
    } catch (error) {
      logger.error(error)
      return {
        statusCode: 500,
        body: {
          error: t('user.error.failedToDeleteUser'),
          errorKey: 'user.error.failedToDeleteUser',
        },
      }
    }
  }
}
