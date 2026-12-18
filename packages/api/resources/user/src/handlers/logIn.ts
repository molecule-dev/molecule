import crypto from 'node:crypto'

import { get, getAnalytics, getLogger } from '@molecule/api-bond'
import { findById, findOne, updateMany, type WhereCondition } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { compare, hash } from '@molecule/api-password'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'
import type { DeviceService } from '@molecule/api-resource-device'

import * as authorization from '../authorization.js'
import { DEFAULT_TWO_FACTOR_GUESS_LIMIT, resolveUserResourceHooks } from '../hooks.js'
import type * as types from '../types.js'
import { hashResetToken } from '../utilities/hashResetToken.js'
import { normalizeEmail } from '../utilities/normalizeEmail.js'
import { notify } from '../utilities/notify.js'
import { matchAndRemoveRecoveryCode, parseStoredRecoveryCodes } from '../utilities/recoveryCodes.js'
import { decryptTwoFactorSecret } from '../utilities/secretCrypto.js'
import {
  consumeSecurityLimit,
  refundSecurityLimit,
  resetSecurityLimit,
} from '../utilities/securityLimits.js'
import { stripSensitiveUserColumns } from '../utilities/stripSensitiveUserColumns.js'
import { withUserTransactionLock } from '../utilities/userLock.js'
import { RESET_TOKEN_TTL_MS } from './resetPassword.js'

const analytics = getAnalytics()
const logger = getLogger()

/**
 * Cached, real bcrypt hash used for the dummy compare on every
 * invalid-credentials path that would otherwise run no KDF (see
 * {@link compareDummyHash}).
 *
 * Computed lazily (not at import time) via the password bond — which honors the
 * configured cost (`SALT_ROUNDS`) — because the bond may not be wired when this
 * module loads. A previous implementation used a hardcoded literal that was
 * structurally malformed (54 chars after the cost prefix instead of 53), so
 * `compare()` short-circuited to `false` in ~0ms WITHOUT running the KDF,
 * defeating the timing-equalization defense and reintroducing a user-enumeration
 * oracle. Deriving the dummy hash from the bond's `hash()` guarantees it is
 * valid and matches the exact work factor of real password hashes.
 *
 * The PROMISE is what is cached, not the resolved value: an invalid-login burst
 * is caller-controlled, and `hash()` is awaited for the whole cost of a KDF, so
 * caching only after it resolves meant every concurrent refusal arriving while
 * the cache was cold ran its OWN full-cost hash — N bcrypt runs where the cache
 * exists to make it one in total. A FAILED hash is never left cached (a
 * rejected promise would make every later refusal reuse it and skip the
 * compare entirely, which is the timing oracle this whole path exists to close).
 */
let dummyHashPromise: Promise<string> | undefined

/**
 * Runs one bcrypt compare against the cached dummy hash, for every request that
 * supplies a password but reaches an invalid-credentials answer WITHOUT having
 * run a real compare — the user-not-found path, the found path whose secrets
 * row is missing, and the found path for an account that carries no password
 * hash (an OAuth-only account). Without these, the ~100-300ms KDF runs for
 * "wrong password" but not for the refusals next to it, so response timing on a
 * known email discloses exactly which accounts exist and which are passwordless
 * — an account-existence oracle aimed at the users with no password attack
 * surface.
 *
 * @param password - The password the caller supplied.
 */
async function compareDummyHash(password: string): Promise<void> {
  try {
    dummyHashPromise ??= hash('molecule-dummy-password')
    await compare(password, await dummyHashPromise)
  } catch (_error) {
    // Best-effort timing equalizer only: a hashing/compare failure must not
    // alter the response or surface an error — every caller answers the same
    // generic invalid-credentials result below either way. Drop the cached
    // promise too, so a hash that FAILED is retried by the next refusal
    // instead of being reused (a rejected promise here would skip the compare
    // for every later request, reopening the oracle this path closes).
    dummyHashPromise = undefined
  }
}

/**
 * Recognize an unadapted credential envelope without inspecting stored accounts.
 * Native top-level fields always take precedence; arbitrary business objects and
 * arrays do not establish that credentials were sent in the wrong wire format.
 * @param body - The incoming JSON body.
 * @returns The misplaced envelope's own key, or undefined for other body shapes.
 */
function nestedCredentialsEnvelope(body: unknown): string | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined
  if (
    ['username', 'email', 'password', 'passwordResetToken'].some((key) => Object.hasOwn(body, key))
  )
    return undefined
  return Object.entries(body).find(([, value]) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const has = (key: string): boolean =>
      Object.hasOwn(value, key) && typeof value[key] === 'string'
    return (has('username') || has('email')) && (has('password') || has('passwordResetToken'))
  })?.[0]
}

/** Request body for user login, supporting password, reset token, and 2FA flows. */
export interface LogInRequest extends MoleculeRequest {
  body: {
    username?: string
    email?: string
    password?: string
    passwordResetToken?: string
    twoFactorToken?: string
    twoFactorCode?: string
    deviceName?: string
  }
}

/**
 * Logs in a user by username or email. Supports password authentication, password reset token
 * authentication (1-hour expiry), and optional two-factor verification via `@molecule/api-two-factor`
 * (TOTP or single-use recovery code). On success, creates/updates a device via the bonded
 * DeviceService, sets JWT authorization, and notifies other devices about the new login.
 *
 * `schema` is optional and NOT used here: login reads stored rows and compares credentials, so
 * there are no props to validate. Statuses: 200 `{ props, accessToken, user }`; 206
 * `{ twoFactorRequired: true }` when the account has 2FA enabled and no `twoFactorToken` was
 * sent; 403 `user.error.invalidCredentials` (wrong password / unknown account / spent reset
 * token) or `user.error.invalidTwoFactorToken`; 429 `user.error.tooManyAttempts` when the
 * per-user 2FA guess limit is exceeded; 500 `user.error.failedToCreateSession` /
 * `user.error.twoFactorVerificationUnavailable` / `user.error.loginFailed`.
 * A credential envelope sent without a request adapter is a 400
 * `user.error.credentialsNested`, before any account lookup. This handler reads
 * flat fields; point the client's `loginEndpoint` at the adapted route, or unwrap
 * the body with `createRequestHandler`'s `mapRequest` before calling it.
 * @param resource - The user resource configuration: `{ name, tableName, schema?, hooks? }`.
 * @param resource.name - The resource name (unused by this handler).
 * @param resource.tableName - The database table name for users.
 * @param resource.schema - Optional. Ignored — login validates credentials, not props.
 * @param resource.hooks - Optional per-resource hooks and limit overrides.
 * @returns A request handler that responds with `{ statusCode: 200, body: { props, accessToken, user } }`
 *   on success, or `{ statusCode: 206, body: { twoFactorRequired: true } }` when 2FA is needed.
 */
export const logIn = ({ tableName, hooks: resourceHooks }: types.HandlerResource) => {
  return async (req: LogInRequest, res: MoleculeResponse) => {
    const rawBody =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}
    const username = typeof rawBody.username === 'string' ? rawBody.username : ''
    const email = typeof rawBody.email === 'string' ? rawBody.email : ''
    const password = typeof rawBody.password === 'string' ? rawBody.password : ''
    const passwordResetToken =
      typeof rawBody.passwordResetToken === 'string' ? rawBody.passwordResetToken : ''
    const bodyWith2FA = rawBody as { twoFactorToken?: unknown; twoFactorCode?: unknown }
    const rawTwoFactorToken =
      bodyWith2FA.twoFactorToken !== undefined &&
      bodyWith2FA.twoFactorToken !== null &&
      bodyWith2FA.twoFactorToken !== ''
        ? bodyWith2FA.twoFactorToken
        : bodyWith2FA.twoFactorCode
    const deviceName =
      typeof rawBody.deviceName === 'string' && rawBody.deviceName ? rawBody.deviceName : 'Unknown'

    try {
      const envelope = nestedCredentialsEnvelope(req.body)
      if (envelope !== undefined) {
        return {
          statusCode: 400,
          body: {
            error: t(
              'user.error.credentialsNested',
              { envelope: JSON.stringify(envelope) },
              {
                defaultValue:
                  'This login endpoint reads credentials at the top level, but this body nests them under {{envelope}}. Set loginEndpoint to the route that unwraps this envelope, or use createRequestHandler with mapRequest to unwrap req.body[{{envelope}}] before handlers.logIn.',
              },
            ),
            errorKey: 'user.error.credentialsNested',
          },
        }
      }

      // Discover the user id by username or email so we can serialize the critical
      // section on that user's lock with resetPassword / updatePassword / verifyTwoFactor.
      let initialUser: types.Props | undefined

      if (username) {
        initialUser =
          (await findOne<types.Props>(tableName, [
            { field: 'username', operator: '=', value: username },
          ])) ?? undefined
      } else if (email) {
        // Emails are stored normalized (lowercased) at signup — look them up the
        // same way, or a mixed-case login (`User@x.com`) never matches its stored
        // lowercase form and the user is locked out of their own account.
        const normalizedEmail = normalizeEmail(email)
        if (normalizedEmail) {
          initialUser =
            (await findOne<types.Props>(tableName, [
              { field: 'email', operator: '=', value: normalizedEmail },
            ])) ?? undefined
        }
      }

      if (!initialUser) {
        // Perform a dummy password compare to prevent timing-based user enumeration.
        // Without this, the ~100-300ms difference between "user not found" (instant)
        // and "wrong password" (bcrypt cost) reveals whether an account exists.
        // The dummy hash MUST be a real, correctly-costed hash so the KDF actually
        // runs at the same work factor as the wrong-password path (see dummyHash docs).
        if (password) await compareDummyHash(password)
        analytics
          .track({ name: 'user.login_failed', properties: { reason: 'invalid_credentials' } })
          .catch((error) => {
            logger.debug('user.login_failed analytics track failed', { error })
          })
        return {
          statusCode: 403,
          body: {
            error: t('user.error.invalidCredentials'),
            errorKey: 'user.error.invalidCredentials',
          },
        }
      }

      const hooks = resolveUserResourceHooks(resourceHooks)

      const txOutcome = await withUserTransactionLock(
        initialUser.id,
        async () => {
          // Re-read the user and secrets rows inside the per-user lock + transaction so any
          // concurrent resetPassword, updatePassword, verifyTwoFactor(enable/disable), or
          // account deletion is strictly serialized across replicas.
          const user =
            (await findOne<types.Props>(tableName, [
              { field: 'id', operator: '=', value: initialUser!.id },
            ])) ?? undefined

          if (!user) {
            if (password) await compareDummyHash(password)
            analytics
              .track({ name: 'user.login_failed', properties: { reason: 'invalid_credentials' } })
              .catch((error) => {
                logger.debug('user.login_failed analytics track failed', { error })
              })
            return {
              ok: false as const,
              response: {
                statusCode: 403,
                body: {
                  error: t('user.error.invalidCredentials'),
                  errorKey: 'user.error.invalidCredentials',
                },
              },
            }
          }

          // Get the user's secrets.
          const secrets = await findById<types.SecretProps>(`${tableName}Secrets`, user.id)

          if (!secrets) {
            // A user row whose secrets row is missing (logInOAuth logs-and-continues
            // when the secrets insert fails) reached this refusal WITHOUT running any
            // KDF, while "no such user" and "wrong password" each ran one — response
            // timing on a known email then separated "this account exists" from both,
            // the same oracle the other invalid-credentials paths fill (see
            // {@link compareDummyHash}). The failure is tracked like them too: a
            // probe against this account was refused either way.
            if (password) await compareDummyHash(password)
            analytics
              .track({ name: 'user.login_failed', properties: { reason: 'invalid_credentials' } })
              .catch((error) => {
                logger.debug('user.login_failed analytics track failed', { error })
              })
            return {
              ok: false as const,
              response: {
                statusCode: 403,
                body: {
                  error: t('user.error.invalidCredentials'),
                  errorKey: 'user.error.invalidCredentials',
                },
              },
            }
          }

          let authenticated = false
          // Whether a REAL bcrypt compare already ran for this request (a stored
          // password hash existed and was compared against): the dummy compare in
          // the refusal path below must fill only the paths where no KDF ran, not
          // stack a second one on top of a real compare.
          let ranPasswordCompare = false
          // Whether authentication came from the one-time reset token (as opposed
          // to a reusable password): its consumption is DEFERRED until every
          // challenge that can still bounce the request (the 2FA challenge below)
          // has passed, and then happens atomically before any session is minted.
          let authenticatedByResetToken = false

          // Try password authentication.
          if (password && secrets.passwordHash) {
            ranPasswordCompare = true
            authenticated = await compare(password, secrets.passwordHash)
          }

          // Try password reset token (constant-time comparison to prevent timing
          // attacks). The stored value is sha256(token) — hash the incoming one.
          // Read-only here: the TTL is checked, but the token is NOT consumed yet.
          if (!authenticated && passwordResetToken && secrets.passwordResetToken) {
            const a = Buffer.from(hashResetToken(passwordResetToken), 'utf-8')
            const b = Buffer.from(secrets.passwordResetToken, 'utf-8')
            if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
              if (secrets.passwordResetTokenAt) {
                const tokenAge = Date.now() - new Date(secrets.passwordResetTokenAt).getTime()
                if (Number.isFinite(tokenAge) && tokenAge >= 0 && tokenAge <= RESET_TOKEN_TTL_MS) {
                  authenticated = true
                  authenticatedByResetToken = true
                }
              }
            }
          }

          if (!authenticated) {
            if (password && !ranPasswordCompare) await compareDummyHash(password)
            analytics
              .track({ name: 'user.login_failed', properties: { reason: 'invalid_credentials' } })
              .catch((error) => {
                logger.debug('user.login_failed analytics track failed', { error })
              })
            return {
              ok: false as const,
              response: {
                statusCode: 403,
                body: {
                  error: t('user.error.invalidCredentials'),
                  errorKey: 'user.error.invalidCredentials',
                },
              },
            }
          }

          // Check for two-factor authentication.
          // Gated on `twoFactorEnabled` ALONE, then refused when the secret is missing.
          if (user.twoFactorEnabled) {
            if (!secrets.twoFactorSecret) {
              logger.error(
                '2FA is enabled for this account but no secret is stored; refusing the login rather than dropping the challenge',
                { userId: user.id },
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
            if (
              rawTwoFactorToken === undefined ||
              rawTwoFactorToken === null ||
              rawTwoFactorToken === ''
            ) {
              analytics
                .track({ name: 'user.two_factor_required', userId: user.id })
                .catch((error) => {
                  logger.debug('user.two_factor_required analytics track failed', {
                    error,
                    userId: user.id,
                  })
                })
              return {
                ok: false as const,
                response: { statusCode: 206, body: { twoFactorRequired: true } },
              }
            }

            const guessLimit =
              hooks.twoFactorGuessLimit === undefined
                ? DEFAULT_TWO_FACTOR_GUESS_LIMIT
                : hooks.twoFactorGuessLimit
            const guessKey = `sec:2fa:guess:${user.id}`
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

            if (typeof rawTwoFactorToken !== 'string') {
              analytics
                .track({ name: 'user.two_factor_failed', userId: user.id })
                .catch((error) => {
                  logger.debug('user.two_factor_failed analytics track failed', {
                    error,
                    userId: user.id,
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

            try {
              const decryptedSecret = await decryptTwoFactorSecret(secrets.twoFactorSecret, user.id)
              const twoFactor = await import('@molecule/api-two-factor')
              const verifyResult = await twoFactor.verify({
                secret: decryptedSecret,
                token: rawTwoFactorToken,
                // Reject a code whose time step was already consumed (replay protection).
                afterTimeStep: secrets.lastTwoFactorTimeStep,
              })

              if (verifyResult.valid) {
                // Persist the consumed time step ATOMICALLY so the same code cannot
                // be replayed on another session/endpoint within its validity window.
                if (verifyResult.timeStep !== undefined) {
                  const previousStep = secrets.lastTwoFactorTimeStep ?? null
                  const stepWhere: WhereCondition[] = [
                    { field: 'id', operator: '=', value: user.id },
                  ]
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
                    analytics
                      .track({ name: 'user.two_factor_failed', userId: user.id })
                      .catch((error) => {
                        logger.debug('user.two_factor_failed analytics track failed', {
                          error,
                          userId: user.id,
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

                if (consumedGuessSlot) {
                  await resetSecurityLimit(guessKey)
                }
              } else {
                // Fall back to single-use recovery codes when TOTP verification did not match.
                const storedHashes = parseStoredRecoveryCodes(secrets.twoFactorRecoveryCodes)
                const recoveryMatch = matchAndRemoveRecoveryCode(
                  rawTwoFactorToken,
                  storedHashes,
                  hooks.recoveryCodeSecret,
                )

                if (!recoveryMatch.matched) {
                  analytics
                    .track({ name: 'user.two_factor_failed', userId: user.id })
                    .catch((error) => {
                      logger.debug('user.two_factor_failed analytics track failed', {
                        error,
                        userId: user.id,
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

                // Atomically consume the matched recovery code (WHERE-guarded on the exact
                // stored value so concurrent replays of the same code cannot both succeed).
                const consumed = await updateMany(
                  `${tableName}Secrets`,
                  [
                    { field: 'id', operator: '=', value: user.id },
                    {
                      field: 'twoFactorRecoveryCodes',
                      operator: '=',
                      value: secrets.twoFactorRecoveryCodes,
                    },
                  ],
                  { twoFactorRecoveryCodes: JSON.stringify(recoveryMatch.remaining) },
                )
                if (consumed.affected !== 1) {
                  analytics
                    .track({ name: 'user.two_factor_failed', userId: user.id })
                    .catch((error) => {
                      logger.debug('user.two_factor_failed analytics track failed', {
                        error,
                        userId: user.id,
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

                if (consumedGuessSlot) {
                  await resetSecurityLimit(guessKey)
                }
              }
            } catch (error) {
              if (consumedGuessSlot) {
                await refundSecurityLimit(guessKey, 1)
              }
              logger.error('2FA verification failed:', error)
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
          }

          // Consume the one-time reset token ATOMICALLY, now that every challenge
          // that can still refuse the request has passed.
          if (authenticatedByResetToken) {
            const consumed = await updateMany(
              `${tableName}Secrets`,
              [
                { field: 'id', operator: '=', value: user.id },
                { field: 'passwordResetToken', operator: '=', value: secrets.passwordResetToken },
              ],
              { passwordResetToken: null, passwordResetTokenAt: null },
            )
            if (consumed.affected !== 1) {
              analytics
                .track({ name: 'user.login_failed', properties: { reason: 'invalid_credentials' } })
                .catch((error) => {
                  logger.debug('user.login_failed analytics track failed', { error })
                })
              return {
                ok: false as const,
                response: {
                  statusCode: 403,
                  body: {
                    error: t('user.error.invalidCredentials'),
                    errorKey: 'user.error.invalidCredentials',
                  },
                },
              }
            }
          }

          // Mint a fresh session device row (preferring `createSession` so two logins
          // sharing a common `deviceName` like "Chrome on macOS" never alias to the
          // same `deviceId` and defeat password-change revocation).
          const device = get<DeviceService>('device')
          const deviceId = await (device?.createSession
            ? device.createSession(user.id, deviceName)
            : device?.createOrUpdate(user.id, deviceName))

          if (!deviceId) {
            return {
              ok: false as const,
              response: {
                statusCode: 500,
                body: {
                  error: t('user.error.failedToCreateSession'),
                  errorKey: 'user.error.failedToCreateSession',
                },
              },
            }
          }

          return { ok: true as const, user, deviceId, authenticatedByResetToken }
        },
        hooks,
      )

      if (!txOutcome.ok) {
        return txOutcome.response
      }

      const { user, deviceId, authenticatedByResetToken } = txOutcome

      // Set authorization strictly AFTER the transaction commits so cookies/headers
      // are never emitted if the transaction rolls back.
      const accessToken = await authorization.setAsync(req, res, { userId: user.id, deviceId })

      // Notify other devices about the login (post-commit).
      notify({
        userId: user.id,
        deviceId,
        title: t('user.notification.newLogin', undefined, {
          locale: ((user as Record<string, unknown>)?.locale as string) || 'en',
        }),
        titleKey: 'user.notification.newLogin',
        body: t(
          'user.notification.newLoginBody',
          { deviceName },
          { locale: ((user as Record<string, unknown>)?.locale as string) || 'en' },
        ),
        bodyKey: 'user.notification.newLoginBody',
      }).catch((_error) => {
        // notify() already logs its own failures internally; this only keeps
        // the floating promise from reporting an unhandled rejection.
      })

      analytics
        .track({
          name: 'user.login',
          userId: user.id,
          properties: { method: authenticatedByResetToken ? 'reset_token' : 'password' },
        })
        .catch((error) => {
          logger.debug('user.login analytics track failed', { error, userId: user.id })
        })

      // `user` is a `SELECT *` row — strip secret columns (email-confirmation /
      // reset tokens, OAuth material, app-added secrets) exactly like a self-read.
      const safeUser = stripSensitiveUserColumns(user as Record<string, unknown>)
      return { statusCode: 200, body: { props: safeUser, accessToken, user: safeUser } }
    } catch (error) {
      logger.error(error)
      return {
        statusCode: 500,
        body: { error: t('user.error.loginFailed'), errorKey: 'user.error.loginFailed' },
      }
    }
  }
}
