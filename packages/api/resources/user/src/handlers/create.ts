import { randomUUID } from 'node:crypto'

import { get, getAnalytics, getLogger } from '@molecule/api-bond'
import { create as storeCreate, findOne } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { hash } from '@molecule/api-password'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'
import { create as resourceCreate } from '@molecule/api-resource'
import type { DeviceService } from '@molecule/api-resource-device'

import * as authorization from '../authorization.js'
import { resolveUserResourceHooks } from '../hooks.js'
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, propsSchema } from '../schema.js'
import type * as types from '../types.js'
import { isValidEmail, normalizeEmail } from '../utilities/normalizeEmail.js'
import { runPasswordPolicyHook } from '../utilities/sessionRevocation.js'
import { stripSensitiveUserColumns } from '../utilities/stripSensitiveUserColumns.js'
import { isNestedBody, USERNAME_RE } from '../utilities/username.js'

const analytics = getAnalytics()
const logger = getLogger()

/** Request body for user creation, including password and optional device name. */
export interface CreateRequest extends MoleculeRequest {
  body: types.CreateProps & {
    password?: string
    deviceName?: string
  }
}

/**
 * Creates a user with username and password. Validates username uniqueness and email format,
 * hashes the password into a separate secrets table, creates a session device via the bonded
 * DeviceService, and sets JWT authorization on the response.
 *
 * **`schema` is optional — omit it and this package's `propsSchema` validates the row.**
 * It must be a Zod object (anything exposing `safeParse`): pass
 * `createResource({ oauthServers, planKeys })` or your own extended schema only when the
 * app constrains or extends user props. A stub such as `schema: {}` is not a schema — the
 * FIRST request answers 400 `resource.error.unknownError` with
 * `TypeError: schema.safeParse is not a function`, after no row has been written.
 *
 * Statuses: 201 `{ props, accessToken, user }`; 400 `user.error.usernameInvalid` /
 * `user.error.bodyNestedUnderUser` / `user.error.passwordRequired` /
 * `user.error.passwordTooLong` / `user.error.passwordTooShort` / `user.error.emailInvalid` /
 * `user.error.badRequest`, or `resource.error.unknownError` when props fail the schema;
 * 403 `user.error.usernameUnavailable` / `user.error.emailAlreadyRegistered`;
 * 500 `user.error.failedToHashPassword` / `user.error.failedToCreateSession`.
 * @param resource - The user resource configuration: `{ name, tableName, schema? }`.
 * @param resource.name - The resource name used in error messages.
 * @param resource.tableName - The database table name for users.
 * @param resource.schema - Optional Zod schema for the created user props. Defaults to `propsSchema`.
 * @returns A request handler that responds with `{ statusCode: 201, body: { props, accessToken, user } }` on success.
 */
export const create = ({
  name,
  tableName,
  schema = propsSchema,
  hooks: resourceHooks,
}: types.HandlerResource) => {
  const createResource = resourceCreate({
    name,
    tableName,
    schema,
  })

  return async (req: CreateRequest, res: MoleculeResponse) => {
    let body!: { password?: string; deviceName?: string }
    let props!: types.CreateProps

    try {
      const { password, deviceName } = req.body
      body = { password, deviceName }

      // SECURITY (P2E-1): build an explicit allow-list of client-writable signup
      // fields. NEVER spread `req.body` into props — that mass-assigns privileged
      // columns. planKey/planExpiresAt/planAutoRenews/emailVerified/oauthServer/
      // oauthId/oauthData/twoFactorEnabled MUST NOT be settable from a signup
      // body (free paid-tier access + email-confirmation bypass + OAuth
      // account-takeover). Those columns are writable only through their
      // dedicated verified flows: updatePlan -> provider confirmation,
      // verifyPayment, the email-confirmation flow, and logInOAuth (which
      // hand-builds its props from the verified provider, not from req.body).
      // Mirrors update.ts, which likewise constructs props field-by-field.
      props = {}

      if (req.body.username !== undefined) {
        // Stored exactly as sent (up to 255 characters), or refused: a rewritten
        // username no longer matches what the user signs in with.
        props.username = String(req.body.username).trim().substring(0, 255)
        if (props.username && !USERNAME_RE.test(props.username)) {
          return {
            statusCode: 400,
            body: {
              error: t('user.error.usernameInvalid', undefined, {
                defaultValue:
                  'Username may use only letters, numbers, dots, hyphens and underscores.',
              }),
              errorKey: 'user.error.usernameInvalid',
            },
          }
        }
      }

      if (req.body.name !== undefined) {
        props.name = String(req.body.name).substring(0, 255)
      }

      if (!body.password && isNestedBody(req.body)) {
        return {
          statusCode: 400,
          body: {
            error: t('user.error.bodyNestedUnderUser', undefined, {
              defaultValue:
                'This body nests its fields under "user"; send username, email and password at the top level.',
            }),
            errorKey: 'user.error.bodyNestedUnderUser',
          },
        }
      }

      if (typeof body.password !== 'string' || !body.password) {
        return {
          statusCode: 400,
          body: {
            error: t('user.error.passwordRequired'),
            errorKey: 'user.error.passwordRequired',
          },
        }
      }

      if (body.password.length > MAX_PASSWORD_LENGTH) {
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

      if (body.password.length < MIN_PASSWORD_LENGTH) {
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

      if (req.body.email !== undefined) {
        if (req.body.email === '' || req.body.email === null) {
          props.email = null
        } else {
          // Normalize (trim + lowercase) BEFORE validation/storage so case and
          // whitespace variants of the same mailbox can't bypass the `email`
          // UNIQUE constraint or the OAuth collision lookup (which also
          // normalizes). Keep the existing length cap.
          const normalizedEmail = normalizeEmail(String(req.body.email))?.substring(0, 1023)
          props.email = normalizedEmail ?? null
          // Basic email validation
          if (props.email && !isValidEmail(props.email)) {
            return {
              statusCode: 400,
              body: { error: t('user.error.emailInvalid'), errorKey: 'user.error.emailInvalid' },
            }
          }
        }
      }
    } catch (err) {
      logger.warn('Failed to parse user create request body', { error: err })
      return {
        statusCode: 400,
        body: { error: t('user.error.badRequest'), errorKey: 'user.error.badRequest' },
      }
    }

    const hooks = resolveUserResourceHooks(resourceHooks)
    try {
      const policyRejection = await runPasswordPolicyHook(hooks, body.password!, {
        action: 'create',
        user: props,
      })
      if (policyRejection) {
        return policyRejection
      }
    } catch (error) {
      logger.error(error)
      return {
        statusCode: 500,
        body: {
          error: t('user.error.failedToCreateUser'),
          errorKey: 'user.error.failedToCreateUser',
        },
      }
    }

    try {
      // Check if username is taken.
      const usernameTaken = Boolean(
        (
          await findOne<{ id: string }>(tableName, [
            { field: 'username', operator: '=', value: props.username },
          ])
        )?.id,
      )

      if (usernameTaken) {
        return {
          statusCode: 403,
          body: {
            error: t('user.error.usernameUnavailable'),
            errorKey: 'user.error.usernameUnavailable',
          },
        }
      }

      if (props.email) {
        const emailTaken = Boolean(
          (
            await findOne<{ id: string }>(tableName, [
              { field: 'email', operator: '=', value: props.email },
            ])
          )?.id,
        )

        if (emailTaken) {
          return {
            statusCode: 403,
            body: {
              error: t('user.error.emailAlreadyRegistered'),
              errorKey: 'user.error.emailAlreadyRegistered',
            },
          }
        }
      }
    } catch (error) {
      logger.error(error)
    }

    // Create the id in advance — the SAME id keys both rows. `usersSecrets` is
    // read by this id (`usersSecrets.id` = `users.id`) and its DDL declares no
    // foreign key, so a secrets row written under another id inserts fine and is
    // then simply never found: login answers "invalid credentials" forever while
    // a self-read of `users` still succeeds.
    const id = randomUUID()

    // If `schema` lacks `safeParse` (e.g. a stub `{}`), let `createResource`
    // reject the request before running the password KDF.
    if (typeof (schema as { safeParse?: unknown })?.safeParse !== 'function') {
      return createResource({ props, id: id as string })
    }

    // Hash the password BEFORE inserting the user row so a hashing rejection
    // (such as bcrypt's 72-byte UTF-8 ceiling) never leaves an orphaned
    // passwordless user row behind.
    let passwordHash: string
    try {
      passwordHash = await hash(body.password!)
    } catch (error) {
      if (error instanceof RangeError) {
        return {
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
        }
      }
      logger.error(error)
      return {
        statusCode: 500,
        body: {
          error: t('user.error.failedToHashPassword'),
          errorKey: 'user.error.failedToHashPassword',
        },
      }
    }

    // Create the user, then the secrets row under that same id.
    const createdResponse = await createResource({ props, id: id as string })

    if (!createdResponse || createdResponse.statusCode !== 201) {
      return createdResponse
    }

    // Store the password hash.
    try {
      const result = await storeCreate(`${tableName}Secrets`, { id, passwordHash })

      if (!result?.affected) {
        throw new Error(`Failed to insert passwordHash into ${tableName}Secrets.`)
      }
    } catch (error) {
      logger.error(error)
      return {
        statusCode: 500,
        body: {
          error: t('user.error.failedToHashPassword'),
          errorKey: 'user.error.failedToHashPassword',
        },
      }
    }

    // User and secrets created — now set up the session.
    try {
      const device = get<DeviceService>('device')
      const deviceName = body.deviceName || 'Unknown'
      const deviceId = await (device?.createSession
        ? device.createSession(id, deviceName)
        : device?.createOrUpdate(id, deviceName))

      if (deviceId) {
        const accessToken = await authorization.setAsync(req, res, { userId: id, deviceId })
        analytics
          .track({ name: 'user.signup', userId: id, properties: { method: 'password' } })
          .catch((error) => {
            logger.debug('user.signup analytics track failed', { error, userId: id })
          })
        analytics
          .identify({
            userId: id,
            email: props.email || undefined,
            name: props.name || undefined,
          })
          .catch((error) => {
            logger.debug('user.signup analytics identify failed', { error, userId: id })
          })

        // Include accessToken and user in the response body so the frontend
        // auth client can store them (it expects { accessToken, user }).
        // Never echo secret columns (a consuming app may write e.g. an email-
        // confirmation token onto the row) — same denylist as a self-read.
        const user = stripSensitiveUserColumns(
          (createdResponse.body?.props ?? { id, ...props }) as Record<string, unknown>,
        )
        return {
          statusCode: 201,
          body: { props: user, accessToken, user },
        }
      } else {
        throw new Error('Failed to create session device.')
      }
    } catch (error) {
      logger.error(error)
      return {
        statusCode: 500,
        body: {
          error: t('user.error.failedToCreateSession'),
          errorKey: 'user.error.failedToCreateSession',
        },
      }
    }
  }
}
