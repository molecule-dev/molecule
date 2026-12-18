import { getAnalytics, getLogger } from '@molecule/api-bond'
import { findById, updateById, updateMany, type WhereCondition } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { compare, hash } from '@molecule/api-password'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { invalidateAllDeviceExistsCache } from '../authorization.js'
import { DEFAULT_TWO_FACTOR_GUESS_LIMIT, resolveUserResourceHooks } from '../hooks.js'
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '../schema.js'
import type * as types from '../types.js'
import {
  matchAndRemoveRecoveryCode,
  parseStoredRecoveryCodes,
  writeSecretsWithRecoveryFallback,
} from '../utilities/recoveryCodes.js'
import { decryptTwoFactorSecret } from '../utilities/secretCrypto.js'
import {
  consumeSecurityLimit,
  refundSecurityLimit,
  resetSecurityLimit,
} from '../utilities/securityLimits.js'
import {
  notifySessionsRevoked,
  revokeUserDevices,
  runPasswordPolicyHook,
} from '../utilities/sessionRevocation.js'
import { withUserTransactionLock } from '../utilities/userLock.js'

const analytics = getAnalytics()
const logger = getLogger()

/** Request body for password update, with current password verification, optional 2FA code, and new password. */
export interface UpdatePasswordRequest extends MoleculeRequest {
  body: {
    currentPassword?: string
    newPassword?: string
    twoFactorCode?: string
    twoFactorToken?: string
    recoveryCode?: string
  }
}

/**
 * Updates a user's password. If the user already has a password hash, the current password
 * must be provided and verified first. The new password is hashed via `@molecule/api-password`
 * and stored in the secrets table.
 *
 * **Body and results.** The flat body needs `newPassword` (8–1024 characters) and, on an
 * account that ALREADY has a password (the password-signup case), `currentPassword` too —
 * there is no variant that changes a password account's password from `newPassword` alone.
 * Missing current password → 400 `user.error.currentPasswordRequired`; wrong → 403
 * `user.error.currentPasswordIncorrect`; an invalid new password is 400
 * `user.error.newPasswordRequired` / `user.error.passwordTooShort` /
 * `user.error.passwordTooLong`. Only an account with no password hash (OAuth-only) may omit
 * `currentPassword`. Success is 200 `{ success: true }` and also clears any outstanding reset
 * token. Never cache or replay the login password to satisfy this check.
 *
 * **Every OTHER session is revoked; the caller's own is kept.** The device rows of all other
 * devices are deleted, so a stolen token on another device dies — but the device this request
 * arrived on stays, and the token that made the request (the `Authorization` header the client
 * is holding) keeps working. A RealWorld-style suite changes the password and then keeps using
 * the same token for the next request; revoking the caller too is what answered its second
 * `PUT /user` with 401. Do not fold a per-user secret into the
 * JWT: the device row is the revocation lever. A caller with no session (a handler invoked
 * outside a request) falls back to revoking every device.
 * @param resource - The user resource configuration (name, tableName, schema, hooks).
 * @param resource.name - The resource name.
 * @param resource.tableName - The database table name for users.
 * @param resource.schema - Optional. Ignored — this handler writes the password hash directly.
 * @param resource.hooks - Optional per-resource hooks and limit overrides.
 * @returns A request handler that responds with `{ statusCode: 200, body: { success: true } }` on success.
 */
export const updatePassword = ({
  name: _name,
  tableName,
  schema: _schema,
  hooks: resourceHooks,
}: types.HandlerResource) => {
  return async (req: UpdatePasswordRequest, res?: MoleculeResponse) => {
    try {
      const id = req.params.id
      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}
      const { currentPassword, newPassword } = rawBody

      if (typeof newPassword !== 'string' || !newPassword) {
        return {
          statusCode: 400,
          body: {
            error: t('user.error.newPasswordRequired'),
            errorKey: 'user.error.newPasswordRequired',
          },
        }
      }

      if (newPassword.length < MIN_PASSWORD_LENGTH) {
        return {
          statusCode: 400,
          body: {
            error: t(
              'user.error.passwordTooShort',
              { min: MIN_PASSWORD_LENGTH },
              {
                defaultValue: 'Password must be at least {{min}} characters',
              },
            ),
            errorKey: 'user.error.passwordTooShort',
          },
        }
      }

      if (newPassword.length > MAX_PASSWORD_LENGTH) {
        return {
          statusCode: 400,
          body: {
            error: t(
              'user.error.passwordTooLong',
              { max: MAX_PASSWORD_LENGTH },
              {
                defaultValue: 'Password must be at most {{max}} characters',
              },
            ),
            errorKey: 'user.error.passwordTooLong',
          },
        }
      }

      const hooks = resolveUserResourceHooks(resourceHooks)
      const policyRejection = await runPasswordPolicyHook(hooks, newPassword, {
        action: 'update',
        user: id ? { id } : undefined,
      })
      if (policyRejection) {
        return policyRejection
      }

      const currentDeviceId = (res?.locals?.session as { deviceId?: string } | undefined)?.deviceId

      const outcome = await withUserTransactionLock(
        id,
        async () => {
          // Get current password hash.
          const secrets = await findById<types.SecretProps>(`${tableName}Secrets`, id)

          // If user has a password, verify the current one.
          if (secrets?.passwordHash) {
            if (typeof currentPassword !== 'string' || !currentPassword) {
              return {
                ok: false as const,
                response: {
                  statusCode: 400,
                  body: {
                    error: t('user.error.currentPasswordRequired'),
                    errorKey: 'user.error.currentPasswordRequired',
                  },
                },
              }
            }

            const isValid = await compare(currentPassword, secrets.passwordHash)
            if (!isValid) {
              return {
                ok: false as const,
                response: {
                  statusCode: 403,
                  body: {
                    error: t('user.error.currentPasswordIncorrect'),
                    errorKey: 'user.error.currentPasswordIncorrect',
                  },
                },
              }
            }
          }

          const guessLimit =
            hooks.twoFactorGuessLimit === undefined
              ? DEFAULT_TWO_FACTOR_GUESS_LIMIT
              : hooks.twoFactorGuessLimit
          const guessKey = `sec:2fa:guess:${id}`

          let matchedTotpTimeStep: number | undefined
          let matchedRecoveryRemaining: string[] | undefined
          let previousRecoveryRaw: string | null | undefined
          let consumedGuessSlot = false

          if (hooks.requireTwoFactorOnPasswordChange) {
            const user = await findById<types.Props>(tableName, id)
            if (user?.twoFactorEnabled) {
              if (!secrets?.twoFactorSecret) {
                logger.error(
                  '2FA is enabled for this account but no secret is stored; refusing password change rather than dropping the challenge',
                  { userId: id },
                )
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

              const bodyWith2FA = rawBody as {
                twoFactorCode?: unknown
                twoFactorToken?: unknown
                recoveryCode?: unknown
              }
              const rawCandidate =
                bodyWith2FA.twoFactorCode !== undefined &&
                bodyWith2FA.twoFactorCode !== null &&
                bodyWith2FA.twoFactorCode !== ''
                  ? bodyWith2FA.twoFactorCode
                  : bodyWith2FA.twoFactorToken !== undefined &&
                      bodyWith2FA.twoFactorToken !== null &&
                      bodyWith2FA.twoFactorToken !== ''
                    ? bodyWith2FA.twoFactorToken
                    : bodyWith2FA.recoveryCode

              if (rawCandidate === undefined || rawCandidate === null || rawCandidate === '') {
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

              if (guessLimit !== false) {
                const limitResult = await consumeSecurityLimit(guessKey, guessLimit)
                if (!limitResult.allowed) {
                  return {
                    ok: false as const,
                    response: {
                      statusCode: 429,
                      body: {
                        error: t('user.error.tooManyAttempts', undefined, {
                          defaultValue: 'Too many failed attempts. Try again later.',
                        }),
                        errorKey: 'user.error.tooManyAttempts',
                      },
                    },
                  }
                }
                consumedGuessSlot = true
              }

              if (typeof rawCandidate !== 'string') {
                analytics.track({ name: 'user.two_factor_failed', userId: id }).catch((error) => {
                  logger.debug('user.two_factor_failed analytics track failed', {
                    error,
                    userId: id,
                  })
                })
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

              let twoFactorVerified = false
              try {
                const decryptedSecret = await decryptTwoFactorSecret(secrets.twoFactorSecret, id)
                const twoFactor = await import('@molecule/api-two-factor')
                const verifyResult = await twoFactor.verify({
                  secret: decryptedSecret,
                  token: rawCandidate,
                  afterTimeStep: secrets.lastTwoFactorTimeStep,
                })

                if (verifyResult.valid) {
                  matchedTotpTimeStep = verifyResult.timeStep
                  twoFactorVerified = true
                } else {
                  const storedHashes = parseStoredRecoveryCodes(secrets.twoFactorRecoveryCodes)
                  const recoveryMatch = matchAndRemoveRecoveryCode(
                    rawCandidate,
                    storedHashes,
                    hooks.recoveryCodeSecret,
                  )
                  if (recoveryMatch.matched) {
                    matchedRecoveryRemaining = recoveryMatch.remaining
                    previousRecoveryRaw = secrets.twoFactorRecoveryCodes
                    twoFactorVerified = true
                  }
                }
              } catch (error) {
                if (consumedGuessSlot) {
                  await refundSecurityLimit(guessKey, 1)
                }
                logger.error('2FA verification during password change failed:', error)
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

              if (!twoFactorVerified) {
                analytics.track({ name: 'user.two_factor_failed', userId: id }).catch((error) => {
                  logger.debug('user.two_factor_failed analytics track failed', {
                    error,
                    userId: id,
                  })
                })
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
            }
          }

          // Hash and store the new password, clearing any outstanding reset token and pending 2FA setup.
          let passwordHash: string
          try {
            passwordHash = await hash(newPassword)
          } catch (error) {
            if (consumedGuessSlot) {
              await refundSecurityLimit(guessKey, 1)
            }
            if (error instanceof RangeError) {
              return {
                ok: false as const,
                response: {
                  statusCode: 400,
                  body: {
                    error: t(
                      'user.error.passwordTooLong',
                      { max: 72 },
                      {
                        defaultValue: 'Password must be at most {{max}} characters',
                      },
                    ),
                    errorKey: 'user.error.passwordTooLong',
                  },
                },
              }
            }
            throw error
          }

          if (matchedTotpTimeStep !== undefined || matchedRecoveryRemaining !== undefined) {
            const where: WhereCondition[] = [{ field: 'id', operator: '=', value: id }]
            const patch: Record<string, unknown> = {
              passwordHash,
              passwordResetToken: null,
              passwordResetTokenAt: null,
              pendingTwoFactorSecret: null,
            }

            if (matchedTotpTimeStep !== undefined) {
              const previousStep = secrets?.lastTwoFactorTimeStep ?? null
              if (previousStep === null) {
                where.push({ field: 'lastTwoFactorTimeStep', operator: 'is_null' })
              } else {
                where.push({
                  field: 'lastTwoFactorTimeStep',
                  operator: '<',
                  value: matchedTotpTimeStep,
                })
              }
              patch.lastTwoFactorTimeStep = matchedTotpTimeStep
            } else if (matchedRecoveryRemaining !== undefined) {
              where.push({
                field: 'twoFactorRecoveryCodes',
                operator: '=',
                value: previousRecoveryRaw,
              })
              patch.twoFactorRecoveryCodes = JSON.stringify(matchedRecoveryRemaining)
            }

            const { result: consumed } = await writeSecretsWithRecoveryFallback(patch, (data) =>
              updateMany(`${tableName}Secrets`, where, data),
            )

            if (consumed.affected !== 1) {
              analytics.track({ name: 'user.two_factor_failed', userId: id }).catch((error) => {
                logger.debug('user.two_factor_failed analytics track failed', { error, userId: id })
              })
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
          } else {
            await updateById(`${tableName}Secrets`, id, {
              passwordHash,
              passwordResetToken: null,
              passwordResetTokenAt: null,
              pendingTwoFactorSecret: null,
            })
          }

          if (consumedGuessSlot) {
            await resetSecurityLimit(guessKey)
          }

          // Revoke the user's sessions — every device EXCEPT the one this request
          // arrived on. That kills a compromised session elsewhere while the token the
          // caller is holding stays valid, which is what lets a client change its own
          // password and keep making authenticated requests. With no session (a handler
          // invoked outside a request) there is no device to spare, so revoke all.
          let revokedDeviceIds: string[] | null = null
          try {
            revokedDeviceIds = await revokeUserDevices(id, currentDeviceId)
          } catch (error) {
            // Non-critical — password was already changed successfully
            logger.warn('Failed to invalidate sessions after password change', {
              error,
              userId: id,
            })
          }

          return { ok: true as const, revokedDeviceIds }
        },
        hooks,
      )

      if (!outcome.ok) {
        return outcome.response
      }

      // Evict this process's positive device-exists cache so no just-deleted
      // device keeps authenticating for the cache TTL — immediate revocation.
      invalidateAllDeviceExistsCache()

      await notifySessionsRevoked(hooks, {
        userId: id,
        deviceIds: outcome.revokedDeviceIds,
        reason: 'password_change',
      })

      analytics.track({ name: 'user.password_changed', userId: id }).catch((error) => {
        logger.debug('user.password_changed analytics track failed', { error, userId: id })
      })

      return { statusCode: 200, body: { success: true } }
    } catch (error) {
      logger.error(error)
      return {
        statusCode: 500,
        body: {
          error: t('user.error.failedToUpdatePassword'),
          errorKey: 'user.error.failedToUpdatePassword',
        },
      }
    }
  }
}
