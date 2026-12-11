import { getAnalytics, getLogger } from '@molecule/api-bond'
import { get } from '@molecule/api-config'
import { findById, updateById, updateMany, type WhereCondition } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import type { MoleculeRequest } from '@molecule/api-resource'

import type * as types from '../types.js'

const analytics = getAnalytics()
const logger = getLogger()

/** Request body for two-factor authentication operations (setup, enable, or disable). */
export interface VerifyTwoFactorRequest extends MoleculeRequest {
  body: {
    token?: string
    action?: 'setup' | 'enable' | 'disable'
  }
}

/**
 * Handles two-factor authentication lifecycle via `@molecule/api-two-factor`:
 * - `setup`: Generates a TOTP secret and returns QR code URLs for authenticator apps.
 * - `enable`: Verifies a TOTP token against the pending secret, then activates 2FA.
 * - `disable`: Verifies a TOTP token against the active secret, then deactivates 2FA.
 * @param resource - The user resource configuration (name, tableName, schema).
 * @param resource.name - The resource name.
 * @param resource.tableName - The database table name for users.
 * @param resource.schema - Optional. Ignored — 2FA state is written to the secrets table directly.
 * @returns A request handler for two-factor authentication operations.
 */
export const verifyTwoFactor = ({
  name: _name,
  tableName,
  schema: _schema,
}: types.HandlerResource) => {
  return async (req: VerifyTwoFactorRequest) => {
    try {
      const id = req.params.id as string
      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}
      const { token, action } = rawBody

      // Get user secrets.
      const secrets = await findById<types.SecretProps>(`${tableName}Secrets`, id)

      if (!secrets) {
        return {
          statusCode: 404,
          body: { error: t('user.error.notFound'), errorKey: 'user.error.notFound' },
        }
      }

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

      if (action === 'setup') {
        // Generate a new secret and return QR code.
        const secret = twoFactor.generateSecret()

        // Store as pending secret.
        await updateById(`${tableName}Secrets`, id, { pendingTwoFactorSecret: secret })

        const appName = get('APP_NAME', 'App') ?? 'App'
        const user = await findById<types.Props>(tableName, id)

        const urls = await twoFactor.getUrls({
          username: user?.username || id,
          service: appName,
          secret,
        })

        return { statusCode: 200, body: { ...urls, secret } }
      }

      if (action === 'enable') {
        if (typeof token !== 'string' || !token) {
          return {
            statusCode: 400,
            body: { error: t('user.error.tokenRequired'), errorKey: 'user.error.tokenRequired' },
          }
        }

        if (!secrets.pendingTwoFactorSecret) {
          return {
            statusCode: 400,
            body: {
              error: t('user.error.noPendingTwoFactorSetup'),
              errorKey: 'user.error.noPendingTwoFactorSetup',
            },
          }
        }

        // Verify the token against the pending secret.
        const verifyResult = await twoFactor.verify({
          secret: secrets.pendingTwoFactorSecret,
          token,
          // Reject a code whose time step was already consumed (replay protection).
          afterTimeStep: secrets.lastTwoFactorTimeStep,
        })

        if (!verifyResult.valid) {
          return {
            statusCode: 403,
            body: { error: t('user.error.invalidToken'), errorKey: 'user.error.invalidToken' },
          }
        }

        // Move pending secret to active and enable 2FA, consuming the code's
        // time step ATOMICALLY so the enabling code can't be replayed
        // (single-use). The UPDATE only matches while the stored step is still
        // OLDER than the one being consumed (or NULL — the first 2FA write),
        // so of two concurrent requests replaying the same code — both read
        // the same stale step, both pass verify() — exactly one wins the row;
        // the loser's guarded write matches nothing and is refused as a replay.
        if (verifyResult.timeStep !== undefined) {
          // `?? null` also maps a runtime NULL (the column is NULL until the
          // first 2FA write) to the is_null branch — SQL `NULL < step` matches
          // no row, so a plain `<` comparison would refuse every FIRST use.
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
          const consumed = await updateMany(`${tableName}Secrets`, stepWhere, {
            twoFactorSecret: secrets.pendingTwoFactorSecret,
            pendingTwoFactorSecret: null,
            lastTwoFactorTimeStep: verifyResult.timeStep,
          })
          if (consumed.affected !== 1) {
            analytics.track({ name: 'user.two_factor_failed', userId: id }).catch((error) => {
              logger.debug('user.two_factor_failed analytics track failed', { error, userId: id })
            })
            return {
              statusCode: 403,
              body: { error: t('user.error.invalidToken'), errorKey: 'user.error.invalidToken' },
            }
          }
        } else {
          // Bond reports no time step — no replay counter to guard on.
          await updateById(`${tableName}Secrets`, id, {
            twoFactorSecret: secrets.pendingTwoFactorSecret,
            pendingTwoFactorSecret: null,
          })
        }

        await updateById(tableName, id, {
          twoFactorEnabled: true,
          updatedAt: new Date().toISOString(),
        })

        analytics.track({ name: 'user.two_factor_enabled', userId: id }).catch((error) => {
          logger.debug('user.two_factor_enabled analytics track failed', { error, userId: id })
        })

        return { statusCode: 200, body: { twoFactorEnabled: true } }
      }

      if (action === 'disable') {
        if (typeof token !== 'string' || !token) {
          return {
            statusCode: 400,
            body: { error: t('user.error.tokenRequired'), errorKey: 'user.error.tokenRequired' },
          }
        }

        if (!secrets.twoFactorSecret) {
          return {
            statusCode: 400,
            body: {
              error: t('user.error.twoFactorNotEnabled'),
              errorKey: 'user.error.twoFactorNotEnabled',
            },
          }
        }

        // Verify the token against the current secret.
        const verifyResult = await twoFactor.verify({
          secret: secrets.twoFactorSecret,
          token,
          // Reject a code whose time step was already consumed (replay protection).
          afterTimeStep: secrets.lastTwoFactorTimeStep,
        })

        if (!verifyResult.valid) {
          return {
            statusCode: 403,
            body: { error: t('user.error.invalidToken'), errorKey: 'user.error.invalidToken' },
          }
        }

        // Disable 2FA, consuming the code's time step ATOMICALLY so the
        // disabling code can't be replayed (single-use) within its validity
        // window. Same guarded UPDATE as enable: it only matches while the
        // stored step is still OLDER than the one being consumed (or NULL —
        // the first 2FA write), so of two concurrent requests replaying the
        // same code exactly one wins the row; the loser sees 0 rows changed
        // and is refused instead of disabling a second time.
        if (verifyResult.timeStep !== undefined) {
          // `?? null` also maps a runtime NULL (the column is NULL until the
          // first 2FA write) to the is_null branch — SQL `NULL < step` matches
          // no row, so a plain `<` comparison would refuse every FIRST use.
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
          const consumed = await updateMany(`${tableName}Secrets`, stepWhere, {
            twoFactorSecret: null,
            pendingTwoFactorSecret: null,
            lastTwoFactorTimeStep: verifyResult.timeStep,
          })
          if (consumed.affected !== 1) {
            analytics.track({ name: 'user.two_factor_failed', userId: id }).catch((error) => {
              logger.debug('user.two_factor_failed analytics track failed', { error, userId: id })
            })
            return {
              statusCode: 403,
              body: { error: t('user.error.invalidToken'), errorKey: 'user.error.invalidToken' },
            }
          }
        } else {
          // Bond reports no time step — no replay counter to guard on.
          await updateById(`${tableName}Secrets`, id, {
            twoFactorSecret: null,
            pendingTwoFactorSecret: null,
          })
        }

        await updateById(tableName, id, {
          twoFactorEnabled: false,
          updatedAt: new Date().toISOString(),
        })

        analytics.track({ name: 'user.two_factor_disabled', userId: id }).catch((error) => {
          logger.debug('user.two_factor_disabled analytics track failed', { error, userId: id })
        })

        return { statusCode: 200, body: { twoFactorEnabled: false } }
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
