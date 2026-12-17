/**
 * Clerk Backend API client — user lookup and management over the runtime's
 * global `fetch`, available once the secret key is connected.
 *
 * @see https://clerk.com/docs/reference/backend-api
 *
 * @module
 */

import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import { ClerkApiError } from './errors.js'
import { requireSecureUrl, resolveSettings, state } from './state.js'
import {
  asArray,
  asString,
  type ClerkHttpResponse,
  isRecord,
  sendJson,
  tracked,
} from './transport.js'
import type {
  ClerkEmailAddress,
  ClerkHttpMethod,
  ClerkListUsersParams,
  ClerkRequestOptions,
  ClerkUser,
  ClerkUserMetadataUpdate,
} from './types.js'

/** What a missing or unusable Backend API setting disables, as the "not configured" error words it. */
const BACKEND_CAPABILITY = 'Clerk user lookup and management'

/**
 * Whether a secret key is available (explicitly configured or via `CLERK_SECRET_KEY`). ALWAYS
 * check this before calling {@link clerkRequest}, {@link getUser} or any other Backend API
 * function: verifying a token needs only the public publishable key, so an app can be fully
 * signed-in-capable with no secret key connected, and admin paths must degrade gracefully or ask
 * the user to connect it.
 *
 * @returns `true` when the Backend API can be called.
 */
export const hasSecretKey = (): boolean => Boolean(resolveSettings().secretKey)

/**
 * Builds a Backend API URL.
 * @param baseUrl - The base URL, without a trailing slash.
 * @param path - The path below the base URL; a missing leading slash is added.
 * @param query - Query parameters; an array becomes a repeated parameter and `undefined` is left out.
 * @returns The absolute URL.
 */
const buildUrl = (baseUrl: string, path: string, query: ClerkRequestOptions['query']): string => {
  const params = new URLSearchParams()
  for (const [name, value] of Object.entries(query ?? {})) {
    if (value === undefined) continue
    for (const item of Array.isArray(value) ? value : [value]) params.append(name, String(item))
  }
  const search = params.toString()
  return `${baseUrl}${path.startsWith('/') ? path : `/${path}`}${search ? `?${search}` : ''}`
}

/**
 * Sends one authenticated Backend API request. The secret key and base URL are read on each call.
 * @param method - The HTTP method.
 * @param path - The path below the base URL.
 * @param options - Query parameters and JSON body.
 * @returns The status and parsed body of a 2xx response.
 * @throws {Error} A 503 `config.notConfigured` error when no secret key is configured, or when `CLERK_BASE_URL` is not an https:// URL (http:// only to a private host) or embeds credentials.
 * @throws {ClerkApiError} When Clerk answers with a non-2xx status.
 */
const send = async (
  method: ClerkHttpMethod,
  path: string,
  options: ClerkRequestOptions = {},
): Promise<ClerkHttpResponse> => {
  const { secretKey, baseUrl } = resolveSettings()
  if (!secretKey) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque Clerk 401 from an unauthenticated request.
    throw configNotConfiguredError('CLERK_SECRET_KEY', BACKEND_CAPABILITY)
  }
  // The secret key rides on every request, so a base URL that would carry it
  // in the clear (or one with embedded credentials) is refused before sending.
  requireSecureUrl('CLERK_BASE_URL', baseUrl, BACKEND_CAPABILITY)
  return sendJson({
    method,
    url: buildUrl(baseUrl, path, options.query),
    bearer: secretKey,
    body: options.body,
  })
}

/**
 * Reads a metadata object off the wire.
 * @param value - The parsed value.
 * @returns The object, or an empty one when the value is not an object.
 */
const toMetadata = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {})

/**
 * Reads a timestamp off the wire.
 * @param value - The parsed value.
 * @returns The number, or `undefined` when the value is not a finite number.
 */
const toTimestamp = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

/**
 * Narrows one entry of a user's `email_addresses`.
 * @param value - The parsed entry.
 * @returns The email address, or `undefined` when the entry has no id or address.
 */
const toEmailAddress = (value: unknown): ClerkEmailAddress | undefined => {
  if (!isRecord(value)) return undefined
  const id = asString(value.id)
  const emailAddress = asString(value.email_address)
  if (!id || !emailAddress) return undefined
  return {
    id,
    emailAddress,
    verified: isRecord(value.verification) && value.verification.status === 'verified',
  }
}

/**
 * Narrows a Backend API user object to {@link ClerkUser}.
 * @param value - The parsed response body.
 * @returns The user, or `undefined` when the value is not a user object.
 */
const toUser = (value: unknown): ClerkUser | undefined => {
  if (!isRecord(value)) return undefined
  const id = asString(value.id)
  if (!id) return undefined
  const emailAddresses = (asArray(value.email_addresses) ?? []).flatMap((entry) => {
    const emailAddress = toEmailAddress(entry)
    return emailAddress ? [emailAddress] : []
  })
  const primary = emailAddresses.find((entry) => entry.id === value.primary_email_address_id)
  return {
    id,
    email: primary?.emailAddress,
    emailVerified: primary?.verified === true,
    emailAddresses,
    username: asString(value.username),
    firstName: asString(value.first_name),
    lastName: asString(value.last_name),
    imageUrl: asString(value.image_url),
    externalId: asString(value.external_id),
    banned: value.banned === true,
    locked: value.locked === true,
    publicMetadata: toMetadata(value.public_metadata),
    privateMetadata: toMetadata(value.private_metadata),
    unsafeMetadata: toMetadata(value.unsafe_metadata),
    createdAt: toTimestamp(value.created_at),
    updatedAt: toTimestamp(value.updated_at),
    lastSignInAt: toTimestamp(value.last_sign_in_at),
  }
}

/**
 * Reads the user a Backend API endpoint answered with.
 * @param response - The 2xx response.
 * @returns The user.
 * @throws {ClerkApiError} When the body is not a user object.
 */
const expectUser = (response: ClerkHttpResponse): ClerkUser => {
  const user = toUser(response.data)
  if (!user) {
    throw new ClerkApiError(response.status, undefined, 'the response is not a Clerk user object')
  }
  return user
}

/**
 * Builds the path of one user's endpoint, refusing an empty id: `/users/` is the LIST endpoint,
 * so an empty id would silently act on something else.
 * @param userId - The Clerk user id.
 * @param suffix - What follows the id, e.g. `/ban`.
 * @returns The path below the base URL.
 * @throws {TypeError} When the id is empty.
 */
const userPath = (userId: string, suffix = ''): string => {
  if (typeof userId !== 'string' || userId.length === 0) {
    throw new TypeError('A Clerk user id is required')
  }
  return `/users/${encodeURIComponent(userId)}${suffix}`
}

/**
 * Runs one request that changes a user and reads the updated user back. Whatever the outcome, the
 * user's cached lookup is dropped afterwards, so `provider.verifyUserToken()` sees the change (a
 * ban above all) on its next call instead of a minute later.
 * @param operation - What the bond is doing, as telemetry names it.
 * @param userId - The Clerk user id.
 * @param run - Sends the request.
 * @returns The updated user.
 */
const changeUser = (
  operation: string,
  userId: string,
  run: () => Promise<ClerkHttpResponse>,
): Promise<ClerkUser> =>
  tracked(operation, async () => {
    try {
      return expectUser(await run())
    } finally {
      state.users.delete(userId)
    }
  })

/**
 * Sends any Clerk Backend API request with the secret key — the escape hatch for endpoints this
 * bond has no function for (Organizations, sessions, invitations, ...). The path is relative to
 * the base URL (`https://api.clerk.com/v1` unless `CLERK_BASE_URL` overrides it), and parameter
 * and field names are the Backend API's own snake_case names.
 *
 * @param method - The HTTP method.
 * @param path - The path below the base URL, e.g. `/organizations` or `/sessions/sess_123/revoke`.
 * @param options - Query parameters and JSON body.
 * @returns The parsed JSON response, untyped: narrow it before use. `undefined` when the response has no JSON body.
 * @throws {Error} A 503 `config.notConfigured` error when no secret key is configured (guard with `hasSecretKey()`).
 * @throws {ClerkApiError} When Clerk answers with a non-2xx status. A network failure rejects with the `fetch` error.
 */
export const clerkRequest = (
  method: ClerkHttpMethod,
  path: string,
  options?: ClerkRequestOptions,
): Promise<unknown> =>
  tracked('request', async () => {
    const response = await send(method, path, options)
    return response.data
  })

/**
 * Looks up one user by Clerk user id (`GET /users/{user_id}`).
 *
 * @param userId - The Clerk user id, e.g. the `userId` a verified token returned.
 * @returns The user, or `null` when Clerk has no user with that id (or the id is empty).
 * @throws {Error} A 503 `config.notConfigured` error when no secret key is configured (guard with `hasSecretKey()`).
 * @throws {ClerkApiError} When Clerk answers with an error other than "not found". A network failure rejects with the `fetch` error.
 */
export const getUser = async (userId: string): Promise<ClerkUser | null> => {
  if (typeof userId !== 'string' || userId.length === 0) return null
  return tracked('getUser', async () => {
    try {
      return expectUser(await send('GET', userPath(userId)))
    } catch (error) {
      // "No such user" is an answer, not a failure: it is neither reported nor thrown.
      if (error instanceof ClerkApiError && error.status === 404) return null
      throw error
    }
  })
}

/**
 * Lists users (`GET /users`), newest first unless `orderBy` says otherwise. Use `emailAddress` to
 * find a user by email.
 *
 * @param params - Filters and paging. Without `limit`, Clerk returns 10 users.
 * @returns The matching users.
 * @throws {Error} A 503 `config.notConfigured` error when no secret key is configured (guard with `hasSecretKey()`).
 * @throws {ClerkApiError} When Clerk answers with a non-2xx status. A network failure rejects with the `fetch` error.
 */
export const listUsers = (params: ClerkListUsersParams = {}): Promise<ClerkUser[]> =>
  tracked('listUsers', async () => {
    const response = await send('GET', '/users', {
      query: {
        email_address: params.emailAddress,
        user_id: params.userId,
        external_id: params.externalId,
        query: params.query,
        limit: params.limit,
        offset: params.offset,
        order_by: params.orderBy,
      },
    })
    // The endpoint answers with a bare array; a cursor page wraps it in `data`.
    const rows =
      asArray(response.data) ?? (isRecord(response.data) ? asArray(response.data.data) : undefined)
    if (!rows) {
      throw new ClerkApiError(
        response.status,
        undefined,
        'the response is not a list of Clerk users',
      )
    }
    return rows.flatMap((row) => {
      const user = toUser(row)
      return user ? [user] : []
    })
  })

/**
 * Merges metadata into a user (`PATCH /users/{user_id}/metadata`). Each object is deep-merged
 * into the stored value rather than replacing it, and a key set to `null` is removed.
 *
 * @param userId - The Clerk user id.
 * @param metadata - The public, private and unsafe metadata to merge.
 * @returns The updated user.
 * @throws {TypeError} When the user id is empty.
 * @throws {Error} A 503 `config.notConfigured` error when no secret key is configured (guard with `hasSecretKey()`).
 * @throws {ClerkApiError} When Clerk answers with a non-2xx status. A network failure rejects with the `fetch` error.
 */
export const updateUserMetadata = async (
  userId: string,
  metadata: ClerkUserMetadataUpdate,
): Promise<ClerkUser> => {
  const path = userPath(userId, '/metadata')
  return changeUser('updateUserMetadata', userId, () =>
    send('PATCH', path, {
      body: {
        public_metadata: metadata.publicMetadata,
        private_metadata: metadata.privateMetadata,
        unsafe_metadata: metadata.unsafeMetadata,
      },
    }),
  )
}

/**
 * Bans a user (`POST /users/{user_id}/ban`): Clerk revokes all their sessions and refuses new
 * sign-ins. A token minted before the ban stays valid until it expires (up to a minute);
 * `provider.verifyUserToken()` rejects it at once when a secret key is connected.
 *
 * @param userId - The Clerk user id.
 * @returns The banned user.
 * @throws {TypeError} When the user id is empty.
 * @throws {Error} A 503 `config.notConfigured` error when no secret key is configured (guard with `hasSecretKey()`).
 * @throws {ClerkApiError} When Clerk answers with a non-2xx status. A network failure rejects with the `fetch` error.
 */
export const banUser = async (userId: string): Promise<ClerkUser> => {
  const path = userPath(userId, '/ban')
  return changeUser('banUser', userId, () => send('POST', path))
}

/**
 * Lifts a user's ban (`POST /users/{user_id}/unban`).
 *
 * @param userId - The Clerk user id.
 * @returns The unbanned user.
 * @throws {TypeError} When the user id is empty.
 * @throws {Error} A 503 `config.notConfigured` error when no secret key is configured (guard with `hasSecretKey()`).
 * @throws {ClerkApiError} When Clerk answers with a non-2xx status. A network failure rejects with the `fetch` error.
 */
export const unbanUser = async (userId: string): Promise<ClerkUser> => {
  const path = userPath(userId, '/unban')
  return changeUser('unbanUser', userId, () => send('POST', path))
}

/**
 * Deletes a user (`DELETE /users/{user_id}`). This cannot be undone.
 *
 * @param userId - The Clerk user id.
 * @returns `true` when Clerk deleted the user, `false` when it has no user with that id.
 * @throws {TypeError} When the user id is empty.
 * @throws {Error} A 503 `config.notConfigured` error when no secret key is configured (guard with `hasSecretKey()`).
 * @throws {ClerkApiError} When Clerk answers with an error other than "not found". A network failure rejects with the `fetch` error.
 */
export const deleteUser = async (userId: string): Promise<boolean> => {
  const path = userPath(userId)
  return tracked('deleteUser', async () => {
    try {
      const response = await send('DELETE', path)
      return isRecord(response.data) && response.data.deleted === true
    } catch (error) {
      // Already gone: the caller's goal is met, so this is neither reported nor thrown.
      if (error instanceof ClerkApiError && error.status === 404) return false
      throw error
    } finally {
      state.users.delete(userId)
    }
  })
}
