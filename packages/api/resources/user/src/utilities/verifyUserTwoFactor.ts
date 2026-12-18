/**
 * Standalone atomic two-factor verification helper for sensitive user routes
 * (account deletion, backup email changes, verified phone changes, etc.).
 *
 * Runs inside {@link withUserTransactionLock} so standalone callers get full
 * per-user transactional locking (`molecule:user:<userId>` + `hooks.acquireUserLock`),
 * while callers already inside an active database transaction participate directly
 * without AB-BA mutex deadlocks.
 *
 * @module
 */

import { get, getAnalytics, getLogger } from '@molecule/api-bond'
import { findById, updateMany, type WhereCondition } from '@molecule/api-database'

import {
  DEFAULT_TWO_FACTOR_GUESS_LIMIT,
  resolveUserResourceHooks,
  type UserResourceHooks,
} from '../hooks.js'
import type * as types from '../types.js'
import { matchAndRemoveRecoveryCode, parseStoredRecoveryCodes } from './recoveryCodes.js'
import { decryptTwoFactorSecret } from './secretCrypto.js'
import { consumeSecurityLimit, refundSecurityLimit, resetSecurityLimit } from './securityLimits.js'
import { withUserTransactionLock } from './userLock.js'

const analytics = getAnalytics()
const logger = getLogger()

/**
 * Candidate two-factor input accepted by {@link verifyUserTwoFactor}.
 * Supports the same aliases accepted by `logIn`, `updatePassword`, and `resetPassword`.
 */
export interface VerifyUserTwoFactorInput {
  /** TOTP token or single-use recovery code. */
  token?: string
  /** Alias for `token` (used by `logIn` / `resetPassword` / `updatePassword`). */
  twoFactorToken?: string
  /** Alias for `token` (used by `logIn` / `resetPassword` / `updatePassword`). */
  twoFactorCode?: string
  /** Single-use recovery code. */
  recoveryCode?: string
}

/**
 * Options controlling {@link verifyUserTwoFactor}.
 */
export interface VerifyUserTwoFactorOptions {
  /** Users table name (`${tableName}Secrets` is queried for 2FA secrets). Defaults to `'users'`. */
  tableName?: string
  /** Optional per-call hooks merged over global `configureUserResource` hooks. */
  hooks?: UserResourceHooks
  /**
   * When `true`, returns `{ verified: false, reason: 'not_enabled' }` if the user does not
   * have two-factor authentication enabled. When `false` (default), returns
   * `{ verified: true, method: 'not_enabled' }`.
   */
  requireEnabled?: boolean
}

/**
 * Discriminated result returned by {@link verifyUserTwoFactor}.
 */
export type VerifyUserTwoFactorResult =
  | {
      /** Verification succeeded (or 2FA is not enabled and `requireEnabled` is `false`). */
      verified: true
      /** How verification succeeded. */
      method: 'not_enabled' | 'totp' | 'recovery'
      /** Number of unused recovery codes remaining after consuming a recovery code. */
      remainingRecoveryCodes?: number
    }
  | {
      /** Verification failed. */
      verified: false
      /** Machine-readable failure reason. */
      reason:
        | 'not_found'
        | 'not_enabled'
        | 'missing_code'
        | 'invalid_code'
        | 'rate_limited'
        | 'unavailable'
      /** Seconds until the caller may retry when `reason === 'rate_limited'`. */
      retryAfter?: number
    }

interface TwoFactorVerifier {
  verify(params: {
    secret: string
    token: string
    afterTimeStep?: number | null
  }): Promise<{ valid: boolean; timeStep?: number; reason?: string }>
}

/**
 * Extracts the first non-empty two-factor candidate from `input` across the standard aliases.
 *
 * @param input - Candidate payload containing `token`, `twoFactorToken`, `twoFactorCode`, or `recoveryCode`.
 * @returns The first non-empty candidate value, or `undefined`.
 */
function extractTwoFactorCandidate(input: VerifyUserTwoFactorInput | unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return undefined
  }
  const body = input as {
    token?: unknown
    twoFactorToken?: unknown
    twoFactorCode?: unknown
    recoveryCode?: unknown
  }
  for (const field of [body.token, body.twoFactorToken, body.twoFactorCode, body.recoveryCode]) {
    if (field !== undefined && field !== null && field !== '') {
      return field
    }
  }
  return undefined
}

/**
 * Resolves the two-factor verifier from the bonded provider (`'two-factor'` or `'twoFactor'`)
 * or falls back to the optional `@molecule/api-two-factor` peer package.
 *
 * @returns A verifier implementing `verify(...)`, or `null` when unavailable.
 */
async function resolveTwoFactorVerifier(): Promise<TwoFactorVerifier | null> {
  const bonded =
    get<Partial<TwoFactorVerifier>>('two-factor') ?? get<Partial<TwoFactorVerifier>>('twoFactor')
  if (bonded && typeof bonded.verify === 'function') {
    return bonded as TwoFactorVerifier
  }
  // Optional peer package: absence is handled cleanly by returning null below.
  const twoFactorModule = await import('@molecule/api-two-factor').catch((_error) => null)
  if (twoFactorModule && typeof twoFactorModule.verify === 'function') {
    return twoFactorModule
  }
  return null
}

/**
 * Atomically verifies a user's two-factor authentication challenge (TOTP token or single-use
 * recovery code) for sensitive account routes (account deletion, backup email changes,
 * verified phone updates, etc.).
 *
 * Executes inside {@link withUserTransactionLock} so standalone callers automatically acquire
 * a transaction and `molecule:user:<userId>` lock (plus `hooks.acquireUserLock`), while callers
 * already inside an active database transaction participate cleanly without AB-BA mutex deadlocks.
 *
 * Enforces the shared per-user `twoFactorGuessLimit` (`sec:2fa:guess:<userId>`), atomic
 * `lastTwoFactorTimeStep` TOTP replay prevention, and atomic single-use recovery code removal
 * (supporting both keyed `hmac-v1:` hashes and legacy `<saltHex>:<sha256Hex>` hashes).
 *
 * @param userId - Canonical id of the user to verify.
 * @param input - Candidate code object (`token`, `twoFactorToken`, `twoFactorCode`, or `recoveryCode`).
 * @param options - Optional table name, hooks override, and `requireEnabled` policy.
 * @returns Verification outcome describing the method used or failure reason.
 */
export async function verifyUserTwoFactor(
  userId: string,
  input: VerifyUserTwoFactorInput,
  options?: VerifyUserTwoFactorOptions,
): Promise<VerifyUserTwoFactorResult> {
  const tableName = options?.tableName ?? 'users'
  const requireEnabled = options?.requireEnabled ?? false
  const hooks = resolveUserResourceHooks(options?.hooks)

  return withUserTransactionLock(
    userId,
    async (): Promise<VerifyUserTwoFactorResult> => {
      const user = await findById<types.Props>(tableName, userId)
      if (!user) {
        return { verified: false, reason: 'not_found' }
      }

      if (!user.twoFactorEnabled) {
        return requireEnabled
          ? { verified: false, reason: 'not_enabled' }
          : { verified: true, method: 'not_enabled' }
      }

      const secrets = await findById<types.SecretProps>(`${tableName}Secrets`, userId)
      if (!secrets?.twoFactorSecret) {
        logger.error(
          '2FA is enabled for this account but no secret is stored; refusing verification rather than dropping the challenge',
          { userId },
        )
        return { verified: false, reason: 'unavailable' }
      }

      const rawCandidate = extractTwoFactorCandidate(input)
      if (
        rawCandidate === undefined ||
        rawCandidate === null ||
        (typeof rawCandidate === 'string' && rawCandidate.trim() === '')
      ) {
        return { verified: false, reason: 'missing_code' }
      }

      const guessLimit =
        hooks.twoFactorGuessLimit === undefined
          ? DEFAULT_TWO_FACTOR_GUESS_LIMIT
          : hooks.twoFactorGuessLimit
      const guessKey = `sec:2fa:guess:${userId}`
      let consumedGuessSlot = false

      if (guessLimit !== false) {
        const limitResult = await consumeSecurityLimit(guessKey, guessLimit)
        if (!limitResult.allowed) {
          return {
            verified: false,
            reason: 'rate_limited',
            retryAfter: limitResult.retryAfterSeconds,
          }
        }
        consumedGuessSlot = true
      }

      if (typeof rawCandidate !== 'string') {
        Promise.resolve(analytics.track({ name: 'user.two_factor_failed', userId })).catch(
          (error) => {
            logger.debug?.('user.two_factor_failed analytics track failed', { error, userId })
          },
        )
        return { verified: false, reason: 'invalid_code' }
      }

      try {
        const decryptedSecret = await decryptTwoFactorSecret(secrets.twoFactorSecret, userId)
        const verifier = await resolveTwoFactorVerifier()
        if (!verifier) {
          throw new Error('Two-factor authentication provider is unavailable.')
        }

        const verifyResult = await verifier.verify({
          secret: decryptedSecret,
          token: rawCandidate,
          afterTimeStep: secrets.lastTwoFactorTimeStep,
        })

        if (verifyResult.valid) {
          if (verifyResult.timeStep !== undefined) {
            const previousStep = secrets.lastTwoFactorTimeStep ?? null
            const stepWhere: WhereCondition[] = [{ field: 'id', operator: '=', value: userId }]
            if (previousStep === null) {
              stepWhere.push({ field: 'lastTwoFactorTimeStep', operator: 'is_null' })
            } else {
              stepWhere.push({
                field: 'lastTwoFactorTimeStep',
                operator: '<',
                value: verifyResult.timeStep,
              })
            }

            const consumed = await updateMany(`${tableName}Secrets`, stepWhere, {
              lastTwoFactorTimeStep: verifyResult.timeStep,
            })
            if (consumed.affected !== 1) {
              Promise.resolve(analytics.track({ name: 'user.two_factor_failed', userId })).catch(
                (error) => {
                  logger.debug?.('user.two_factor_failed analytics track failed', { error, userId })
                },
              )
              return { verified: false, reason: 'invalid_code' }
            }
          }

          if (consumedGuessSlot) {
            await resetSecurityLimit(guessKey)
          }
          return { verified: true, method: 'totp' }
        }

        const storedHashes = parseStoredRecoveryCodes(secrets.twoFactorRecoveryCodes)
        const recoveryMatch = matchAndRemoveRecoveryCode(
          rawCandidate,
          storedHashes,
          hooks.recoveryCodeSecret,
        )
        if (!recoveryMatch.matched) {
          Promise.resolve(analytics.track({ name: 'user.two_factor_failed', userId })).catch(
            (error) => {
              logger.debug?.('user.two_factor_failed analytics track failed', { error, userId })
            },
          )
          return { verified: false, reason: 'invalid_code' }
        }

        const consumed = await updateMany(
          `${tableName}Secrets`,
          [
            { field: 'id', operator: '=', value: userId },
            {
              field: 'twoFactorRecoveryCodes',
              operator: '=',
              value: secrets.twoFactorRecoveryCodes,
            },
          ],
          { twoFactorRecoveryCodes: JSON.stringify(recoveryMatch.remaining) },
        )
        if (consumed.affected !== 1) {
          Promise.resolve(analytics.track({ name: 'user.two_factor_failed', userId })).catch(
            (error) => {
              logger.debug?.('user.two_factor_failed analytics track failed', { error, userId })
            },
          )
          return { verified: false, reason: 'invalid_code' }
        }

        if (consumedGuessSlot) {
          await resetSecurityLimit(guessKey)
        }
        return {
          verified: true,
          method: 'recovery',
          remainingRecoveryCodes: recoveryMatch.remaining.length,
        }
      } catch (error) {
        if (consumedGuessSlot) {
          await refundSecurityLimit(guessKey, 1)
        }
        logger.error('2FA verification failed:', error)
        return { verified: false, reason: 'unavailable' }
      }
    },
    hooks,
  )
}
