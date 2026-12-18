import { getAnalytics, getLogger } from '@molecule/api-bond'
import { get } from '@molecule/api-config'
import { findById, updateById, updateMany, type WhereCondition } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { compare } from '@molecule/api-password'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { invalidateAllDeviceExistsCache } from '../authorization.js'
import {
  DEFAULT_RECOVERY_CODE_COUNT,
  DEFAULT_RECOVERY_CODE_LENGTH,
  DEFAULT_TWO_FACTOR_GUESS_LIMIT,
  resolveUserResourceHooks,
} from '../hooks.js'
import type * as types from '../types.js'
import {
  generateRecoveryCodes,
  matchAndRemoveRecoveryCode,
  parseStoredRecoveryCodes,
  writeSecretsWithRecoveryFallback,
} from '../utilities/recoveryCodes.js'
import { decryptTwoFactorSecret, encryptTwoFactorSecret } from '../utilities/secretCrypto.js'
import {
  consumeSecurityLimit,
  refundSecurityLimit,
  resetSecurityLimit,
} from '../utilities/securityLimits.js'
import { notifySessionsRevoked, revokeUserDevices } from '../utilities/sessionRevocation.js'
import { withUserLock, withUserTransactionLock } from '../utilities/userLock.js'

const analytics = getAnalytics()
const logger = getLogger()

/** Request body for two-factor authentication operations (setup, enable, disable, or regenerate). */
export interface VerifyTwoFactorRequest extends MoleculeRequest {
  body: {
    token?: string
    action?: 'setup' | 'enable' | 'disable' | 'regenerate'
    currentPassword?: string
    password?: string
    recoveryCode?: string
  }
}

/**
 * Re-authenticates password-backed accounts using the submitted current password.
 * OAuth-only accounts (no `passwordHash`) pass naturally without a password.
 *
 * @param secrets - The user's `usersSecrets` row.
 * @param submittedPassword - Submitted `currentPassword` (or `password` alias).
 * @returns A 400/403 rejection response if verification fails, or `null` when allowed.
 */
async function requireCurrentPasswordIfPasswordAccount(
  secrets: types.SecretProps,
  submittedPassword: string,
): Promise<{ statusCode: number; body: { error: string; errorKey: string } } | null> {
  if (!secrets.passwordHash) {
    return null
  }
  if (!submittedPassword) {
    return {
      statusCode: 400,
      body: {
        error: t('user.error.currentPasswordRequired'),
        errorKey: 'user.error.currentPasswordRequired',
      },
    }
  }
  const isValid = await compare(submittedPassword, secrets.passwordHash)
  if (!isValid) {
    return {
      statusCode: 403,
      body: {
        error: t('user.error.currentPasswordIncorrect'),
        errorKey: 'user.error.currentPasswordIncorrect',
      },
    }
  }
  return null
}

/**
 * Handles two-factor authentication lifecycle via `@molecule/api-two-factor`:
 * - `setup`: Re-authenticates password accounts, generates an encrypted pending TOTP secret,
 *   and returns QR code URLs and the plaintext secret for authenticator enrollment.
 * - `enable`: Verifies a TOTP token against the pending secret under a per-user transaction lock,
 *   activates 2FA, and returns freshly generated single-use recovery codes.
 * - `disable`: Re-authenticates password accounts, verifies a TOTP token or single-use recovery
 *   code under a per-user transaction lock, clears 2FA state and recovery codes, and revokes all
 *   other active device sessions.
 * - `regenerate`: Re-authenticates password accounts, verifies a live TOTP token under a per-user
 *   transaction lock, and replaces stored recovery codes with a fresh set.
 * @param resource - The user resource configuration (name, tableName, schema, hooks).
 * @param resource.name - The resource name.
 * @param resource.tableName - The database table name for users.
 * @param resource.schema - Optional. Ignored — 2FA state is written to the secrets table directly.
 * @param resource.hooks - Optional per-resource hooks and limit overrides.
 * @returns A request handler for two-factor authentication operations.
 */
export const verifyTwoFactor = ({
  name: _name,
  tableName,
  schema: _schema,
  hooks: resourceHooks,
}: types.HandlerResource) => {
  return async (req: VerifyTwoFactorRequest, res?: MoleculeResponse) => {
    try {
      const id = req.params.id as string
      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}
      const { token, action } = rawBody
      const submittedPassword =
        typeof rawBody.currentPassword === 'string' && rawBody.currentPassword.length > 0
          ? rawBody.currentPassword
          : typeof rawBody.password === 'string' && rawBody.password.length > 0
            ? rawBody.password
            : ''

      // Optional module: absence is the designed degradation path (handled
      // right below), not a failure to report.
      const twoFactor = await import('@molecule/api-two-factor').catch((_error) => null)
      if (!twoFactor) {
        return {
          statusCode: 500,
          body: {
            error: t('user.error.twoFactorNotAvailable'),
            errorKey: 'user.error.twoFactorNotAvailable',
          },
        }
      }

      const hooks = resolveUserResourceHooks(resourceHooks)
      const requirePassword = hooks.requirePasswordForTwoFactor !== false
      const guessLimit =
        hooks.twoFactorGuessLimit === undefined
          ? DEFAULT_TWO_FACTOR_GUESS_LIMIT
          : hooks.twoFactorGuessLimit
      const guessKey = `sec:2fa:guess:${id}`
      const recoveryCount = hooks.recoveryCodeCount ?? DEFAULT_RECOVERY_CODE_COUNT
      const recoveryLength = hooks.recoveryCodeLength ?? DEFAULT_RECOVERY_CODE_LENGTH
      const recoverySecret = hooks.recoveryCodeSecret

      if (action === 'setup') {
        return await withUserLock(id, async () => {
          const secrets = await findById<types.SecretProps>(`${tableName}Secrets`, id)
          if (!secrets) {
            return {
              statusCode: 404,
              body: { error: t('user.error.notFound'), errorKey: 'user.error.notFound' },
            }
          }

          if (requirePassword) {
            const passwordRejection = await requireCurrentPasswordIfPasswordAccount(
              secrets,
              submittedPassword,
            )
            if (passwordRejection) {
              return passwordRejection
            }
          }

          // Generate a new secret and store encrypted (when an encryption bond is present).
          const secret = twoFactor.generateSecret()
          const storedSecret = await encryptTwoFactorSecret(secret, id)

          await updateById(`${tableName}Secrets`, id, { pendingTwoFactorSecret: storedSecret })

          const appName = get('APP_NAME', 'App') ?? 'App'
          const user = await findById<types.Props>(tableName, id)

          const urls = await twoFactor.getUrls({
            username: user?.username || id,
            service: appName,
            secret,
          })

          return { statusCode: 200, body: { ...urls, secret } }
        })
      }

      if (action === 'enable') {
        if (typeof token !== 'string' || !token) {
          return {
            statusCode: 400,
            body: { error: t('user.error.tokenRequired'), errorKey: 'user.error.tokenRequired' },
          }
        }

        const txOutcome = await withUserTransactionLock(
          id,
          async () => {
            const secrets = await findById<types.SecretProps>(`${tableName}Secrets`, id)
            if (!secrets) {
              return {
                ok: false as const,
                response: {
                  statusCode: 404,
                  body: { error: t('user.error.notFound'), errorKey: 'user.error.notFound' },
                },
              }
            }

            if (!secrets.pendingTwoFactorSecret) {
              return {
                ok: false as const,
                response: {
                  statusCode: 400,
                  body: {
                    error: t('user.error.noPendingTwoFactorSetup'),
                    errorKey: 'user.error.noPendingTwoFactorSetup',
                  },
                },
              }
            }

            let consumedGuessSlot = false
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

            let plainPendingSecret: string
            let verifyResult: { valid: boolean; timeStep?: number }
            try {
              plainPendingSecret = await decryptTwoFactorSecret(secrets.pendingTwoFactorSecret, id)
              verifyResult = await twoFactor.verify({
                secret: plainPendingSecret,
                token,
                // Reject a code whose time step was already consumed (replay protection).
                afterTimeStep: secrets.lastTwoFactorTimeStep,
              })
            } catch (error) {
              if (consumedGuessSlot) {
                await refundSecurityLimit(guessKey, 1)
              }
              throw error
            }

            if (!verifyResult.valid) {
              return {
                ok: false as const,
                response: {
                  statusCode: 403,
                  body: {
                    error: t('user.error.invalidToken'),
                    errorKey: 'user.error.invalidToken',
                  },
                },
              }
            }

            const { codes: recoveryCodes, hashes: recoveryHashes } = generateRecoveryCodes(
              recoveryCount,
              { length: recoveryLength, secret: recoverySecret },
            )
            const encryptedActiveSecret = await encryptTwoFactorSecret(plainPendingSecret, id)
            let droppedRecoveryCodes: boolean

            // Move pending secret to active and enable 2FA, consuming the code's
            // time step ATOMICALLY so the enabling code can't be replayed
            // (single-use). The UPDATE only matches while the stored step is still
            // OLDER than the one being consumed (or NULL — the first 2FA write),
            // so of two concurrent requests replaying the same code — both read
            // the same stale step, both pass verify() — exactly one wins the row;
            // the loser's guarded write matches nothing and is refused as a replay.
            if (verifyResult.timeStep !== undefined) {
              const previousStep = secrets.lastTwoFactorTimeStep ?? null
              const stepWhere: WhereCondition[] = [{ field: 'id', operator: '=', value: id }]
              if (previousStep === null) {
                stepWhere.push({ field: 'lastTwoFactorTimeStep', operator: 'is_null' })
              } else {
                stepWhere.push({
                  field: 'lastTwoFactorTimeStep',
                  operator: '<',
                  value: verifyResult.timeStep,
                })
              }
              const written = await writeSecretsWithRecoveryFallback(
                {
                  twoFactorSecret: encryptedActiveSecret,
                  pendingTwoFactorSecret: null,
                  lastTwoFactorTimeStep: verifyResult.timeStep,
                  twoFactorRecoveryCodes: JSON.stringify(recoveryHashes),
                },
                (data) => updateMany(`${tableName}Secrets`, stepWhere, data),
              )
              droppedRecoveryCodes = written.droppedRecoveryCodes
              if (written.result.affected !== 1) {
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
                      error: t('user.error.invalidToken'),
                      errorKey: 'user.error.invalidToken',
                    },
                  },
                }
              }
            } else {
              // Bond reports no time step — no replay counter to guard on.
              const written = await writeSecretsWithRecoveryFallback(
                {
                  twoFactorSecret: encryptedActiveSecret,
                  pendingTwoFactorSecret: null,
                  twoFactorRecoveryCodes: JSON.stringify(recoveryHashes),
                },
                (data) => updateById(`${tableName}Secrets`, id, data),
              )
              droppedRecoveryCodes = written.droppedRecoveryCodes
            }

            if (consumedGuessSlot) {
              await resetSecurityLimit(guessKey)
            }

            await updateById(tableName, id, {
              twoFactorEnabled: true,
              updatedAt: new Date().toISOString(),
            })

            return {
              ok: true as const,
              recoveryCodes: droppedRecoveryCodes ? [] : recoveryCodes,
            }
          },
          hooks,
        )

        if (!txOutcome.ok) {
          return txOutcome.response
        }

        analytics.track({ name: 'user.two_factor_enabled', userId: id }).catch((error) => {
          logger.debug('user.two_factor_enabled analytics track failed', { error, userId: id })
        })

        return {
          statusCode: 200,
          body: { twoFactorEnabled: true, recoveryCodes: txOutcome.recoveryCodes },
        }
      }

      if (action === 'disable') {
        const rawCandidate =
          typeof token === 'string' && token
            ? token
            : typeof rawBody.recoveryCode === 'string' && rawBody.recoveryCode
              ? rawBody.recoveryCode
              : ''
        const currentDeviceId = (res?.locals?.session as { deviceId?: string } | undefined)
          ?.deviceId

        const txOutcome = await withUserTransactionLock(
          id,
          async () => {
            const secrets = await findById<types.SecretProps>(`${tableName}Secrets`, id)
            if (!secrets) {
              return {
                ok: false as const,
                response: {
                  statusCode: 404,
                  body: { error: t('user.error.notFound'), errorKey: 'user.error.notFound' },
                },
              }
            }

            if (requirePassword) {
              const passwordRejection = await requireCurrentPasswordIfPasswordAccount(
                secrets,
                submittedPassword,
              )
              if (passwordRejection) {
                return { ok: false as const, response: passwordRejection }
              }
            }

            if (!rawCandidate) {
              return {
                ok: false as const,
                response: {
                  statusCode: 400,
                  body: {
                    error: t('user.error.tokenRequired'),
                    errorKey: 'user.error.tokenRequired',
                  },
                },
              }
            }

            if (!secrets.twoFactorSecret) {
              return {
                ok: false as const,
                response: {
                  statusCode: 400,
                  body: {
                    error: t('user.error.twoFactorNotEnabled'),
                    errorKey: 'user.error.twoFactorNotEnabled',
                  },
                },
              }
            }

            let consumedGuessSlot = false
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

            let verifyResult: { valid: boolean; timeStep?: number }
            let matchedViaRecoveryCode = false
            try {
              const plainActiveSecret = await decryptTwoFactorSecret(secrets.twoFactorSecret, id)
              verifyResult = await twoFactor.verify({
                secret: plainActiveSecret,
                token: rawCandidate,
                // Reject a code whose time step was already consumed (replay protection).
                afterTimeStep: secrets.lastTwoFactorTimeStep,
              })

              if (!verifyResult.valid) {
                const storedHashes = parseStoredRecoveryCodes(secrets.twoFactorRecoveryCodes)
                const recoveryMatch = matchAndRemoveRecoveryCode(
                  rawCandidate,
                  storedHashes,
                  recoverySecret,
                )
                if (recoveryMatch.matched) {
                  matchedViaRecoveryCode = true
                }
              }
            } catch (error) {
              if (consumedGuessSlot) {
                await refundSecurityLimit(guessKey, 1)
              }
              throw error
            }

            if (!verifyResult.valid && !matchedViaRecoveryCode) {
              return {
                ok: false as const,
                response: {
                  statusCode: 403,
                  body: {
                    error: t('user.error.invalidToken'),
                    errorKey: 'user.error.invalidToken',
                  },
                },
              }
            }

            // Disable 2FA, consuming the TOTP step or recovery code ATOMICALLY so the
            // disabling credential can't be replayed concurrently.
            if (verifyResult.valid && verifyResult.timeStep !== undefined) {
              const previousStep = secrets.lastTwoFactorTimeStep ?? null
              const stepWhere: WhereCondition[] = [{ field: 'id', operator: '=', value: id }]
              if (previousStep === null) {
                stepWhere.push({ field: 'lastTwoFactorTimeStep', operator: 'is_null' })
              } else {
                stepWhere.push({
                  field: 'lastTwoFactorTimeStep',
                  operator: '<',
                  value: verifyResult.timeStep,
                })
              }
              const written = await writeSecretsWithRecoveryFallback(
                {
                  twoFactorSecret: null,
                  pendingTwoFactorSecret: null,
                  lastTwoFactorTimeStep: verifyResult.timeStep,
                  twoFactorRecoveryCodes: null,
                },
                (data) => updateMany(`${tableName}Secrets`, stepWhere, data),
              )
              if (written.result.affected !== 1) {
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
                      error: t('user.error.invalidToken'),
                      errorKey: 'user.error.invalidToken',
                    },
                  },
                }
              }
            } else if (matchedViaRecoveryCode) {
              const written = await writeSecretsWithRecoveryFallback(
                {
                  twoFactorSecret: null,
                  pendingTwoFactorSecret: null,
                  twoFactorRecoveryCodes: null,
                },
                (data) =>
                  updateMany(
                    `${tableName}Secrets`,
                    [
                      { field: 'id', operator: '=', value: id },
                      {
                        field: 'twoFactorRecoveryCodes',
                        operator: '=',
                        value: secrets.twoFactorRecoveryCodes,
                      },
                    ],
                    data,
                  ),
              )
              if (written.result.affected !== 1) {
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
                      error: t('user.error.invalidToken'),
                      errorKey: 'user.error.invalidToken',
                    },
                  },
                }
              }
            } else {
              // Bond reports no time step — no replay counter to guard on.
              await writeSecretsWithRecoveryFallback(
                {
                  twoFactorSecret: null,
                  pendingTwoFactorSecret: null,
                  twoFactorRecoveryCodes: null,
                },
                (data) => updateById(`${tableName}Secrets`, id, data),
              )
            }

            if (consumedGuessSlot) {
              await resetSecurityLimit(guessKey)
            }

            await updateById(tableName, id, {
              twoFactorEnabled: false,
              updatedAt: new Date().toISOString(),
            })

            // Revoke all other active sessions (keeping the caller's own session when present).
            let revokedDeviceIds: string[] | null = null
            try {
              revokedDeviceIds = await revokeUserDevices(id, currentDeviceId)
            } catch (error) {
              logger.warn(
                'Failed to invalidate sessions after disabling two-factor authentication',
                {
                  userId: id,
                  error,
                },
              )
            }

            return { ok: true as const, revokedDeviceIds }
          },
          hooks,
        )

        if (!txOutcome.ok) {
          return txOutcome.response
        }

        invalidateAllDeviceExistsCache()

        await notifySessionsRevoked(hooks, {
          userId: id,
          deviceIds: txOutcome.revokedDeviceIds,
          reason: 'two_factor_disabled',
        })

        analytics.track({ name: 'user.two_factor_disabled', userId: id }).catch((error) => {
          logger.debug('user.two_factor_disabled analytics track failed', { error, userId: id })
        })

        return { statusCode: 200, body: { twoFactorEnabled: false } }
      }

      if (action === 'regenerate') {
        const txOutcome = await withUserTransactionLock(
          id,
          async () => {
            const secrets = await findById<types.SecretProps>(`${tableName}Secrets`, id)
            if (!secrets) {
              return {
                ok: false as const,
                response: {
                  statusCode: 404,
                  body: { error: t('user.error.notFound'), errorKey: 'user.error.notFound' },
                },
              }
            }

            if (requirePassword) {
              const passwordRejection = await requireCurrentPasswordIfPasswordAccount(
                secrets,
                submittedPassword,
              )
              if (passwordRejection) {
                return { ok: false as const, response: passwordRejection }
              }
            }

            if (typeof token !== 'string' || !token) {
              return {
                ok: false as const,
                response: {
                  statusCode: 400,
                  body: {
                    error: t('user.error.tokenRequired'),
                    errorKey: 'user.error.tokenRequired',
                  },
                },
              }
            }

            if (!secrets.twoFactorSecret) {
              return {
                ok: false as const,
                response: {
                  statusCode: 400,
                  body: {
                    error: t('user.error.twoFactorNotEnabled'),
                    errorKey: 'user.error.twoFactorNotEnabled',
                  },
                },
              }
            }

            let consumedGuessSlot = false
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

            let verifyResult: { valid: boolean; timeStep?: number }
            try {
              const plainActiveSecret = await decryptTwoFactorSecret(secrets.twoFactorSecret, id)
              verifyResult = await twoFactor.verify({
                secret: plainActiveSecret,
                token,
                afterTimeStep: secrets.lastTwoFactorTimeStep,
              })
            } catch (error) {
              if (consumedGuessSlot) {
                await refundSecurityLimit(guessKey, 1)
              }
              throw error
            }

            if (!verifyResult.valid) {
              return {
                ok: false as const,
                response: {
                  statusCode: 403,
                  body: {
                    error: t('user.error.invalidToken'),
                    errorKey: 'user.error.invalidToken',
                  },
                },
              }
            }

            const { codes: recoveryCodes, hashes: recoveryHashes } = generateRecoveryCodes(
              recoveryCount,
              { length: recoveryLength, secret: recoverySecret },
            )
            let droppedRecoveryCodes: boolean

            if (verifyResult.timeStep !== undefined) {
              const previousStep = secrets.lastTwoFactorTimeStep ?? null
              const stepWhere: WhereCondition[] = [{ field: 'id', operator: '=', value: id }]
              if (previousStep === null) {
                stepWhere.push({ field: 'lastTwoFactorTimeStep', operator: 'is_null' })
              } else {
                stepWhere.push({
                  field: 'lastTwoFactorTimeStep',
                  operator: '<',
                  value: verifyResult.timeStep,
                })
              }
              const written = await writeSecretsWithRecoveryFallback(
                {
                  lastTwoFactorTimeStep: verifyResult.timeStep,
                  twoFactorRecoveryCodes: JSON.stringify(recoveryHashes),
                },
                (data) => updateMany(`${tableName}Secrets`, stepWhere, data),
              )
              droppedRecoveryCodes = written.droppedRecoveryCodes
              if (written.result.affected !== 1) {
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
                      error: t('user.error.invalidToken'),
                      errorKey: 'user.error.invalidToken',
                    },
                  },
                }
              }
            } else {
              const written = await writeSecretsWithRecoveryFallback(
                {
                  twoFactorRecoveryCodes: JSON.stringify(recoveryHashes),
                },
                (data) => updateById(`${tableName}Secrets`, id, data),
              )
              droppedRecoveryCodes = written.droppedRecoveryCodes
            }

            if (consumedGuessSlot) {
              await resetSecurityLimit(guessKey)
            }

            return {
              ok: true as const,
              recoveryCodes: droppedRecoveryCodes ? [] : recoveryCodes,
            }
          },
          hooks,
        )

        if (!txOutcome.ok) {
          return txOutcome.response
        }

        analytics
          .track({ name: 'user.two_factor_recovery_codes_regenerated', userId: id })
          .catch((error) => {
            logger.debug('user.two_factor_recovery_codes_regenerated analytics track failed', {
              error,
              userId: id,
            })
          })

        return { statusCode: 200, body: { recoveryCodes: txOutcome.recoveryCodes } }
      }

      return {
        statusCode: 400,
        body: { error: t('user.error.invalidAction'), errorKey: 'user.error.invalidAction' },
      }
    } catch (error) {
      logger.error(error)
      return {
        statusCode: 500,
        body: {
          error: t('user.error.twoFactorOperationFailed'),
          errorKey: 'user.error.twoFactorOperationFailed',
        },
      }
    }
  }
}
