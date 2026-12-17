/**
 * External authentication provider implementation using Clerk.
 *
 * Verifies Clerk session tokens against the instance's JWKS — the publishable
 * key is PUBLIC, so verification requires NO secret. With a secret key
 * connected it also asks the Backend API for the user's email, which Clerk's
 * default session token does not carry.
 *
 * @see https://clerk.com/docs/guides/sessions/manual-jwt-verification
 *
 * @module
 */

import './secrets.js'

import { getLogger } from '@molecule/api-bond'
import type { ExternalAuthProvider, ExternalAuthUser } from '@molecule/api-external-auth'

import { getUser, hasSecretKey } from './client.js'
import { CLERK_USER_CACHE_TTL_MS } from './constants.js'
import { state } from './state.js'
import type { ClerkUser } from './types.js'
import { verifySessionToken } from './verify.js'

const logger = getLogger()

/** Past this many cached users the oldest lookup is dropped. */
const MAX_CACHED_USERS = 1000

/**
 * Looks up a user through the Backend API, reusing a lookup made within the last minute and
 * sharing one request between the parallel API calls of a page load.
 * @param userId - The Clerk user id of a verified token.
 * @param now - The current time, in milliseconds since the Unix epoch.
 * @returns The user, or `null` when Clerk has no such user.
 */
const lookupUser = async (userId: string, now: number): Promise<ClerkUser | null> => {
  const cached = state.users.get(userId)
  if (cached && now < cached.expiresAt) return cached.user

  state.users.delete(userId)
  if (state.users.size >= MAX_CACHED_USERS) {
    const oldest = state.users.keys().next().value
    if (oldest !== undefined) state.users.delete(oldest)
  }
  const user = getUser(userId)
  state.users.set(userId, { expiresAt: now + CLERK_USER_CACHE_TTL_MS, user })
  try {
    return await user
  } catch (error) {
    // A failed lookup is not cached: the next verification asks Clerk again.
    if (state.users.get(userId)?.user === user) state.users.delete(userId)
    throw error
  }
}

/**
 * External authentication provider backed by Clerk. Wire it at startup:
 * `setProvider(provider)` from `@molecule/api-external-auth`.
 *
 * `verifyUserToken(token)` resolves `{ userId, email }` for a valid Clerk session token and `null`
 * for an invalid, expired or empty one. `email` is the token's `email` claim when the instance
 * added one, else the user's primary email address from the Backend API when a secret key is
 * connected, else `undefined`. When that lookup runs and Clerk reports the user deleted or
 * banned, the token is rejected (`null`); when the lookup itself fails, the verified `userId` is
 * still returned, without an email.
 */
export const provider: ExternalAuthProvider = {
  async verifyUserToken(token: string): Promise<ExternalAuthUser | null> {
    const session = await verifySessionToken(token)
    if (!session) return null
    if (session.email || !hasSecretKey()) {
      return { userId: session.userId, email: session.email }
    }

    let user: ClerkUser | null
    try {
      user = await lookupUser(session.userId, Date.now())
    } catch (error) {
      // The token IS verified; only the optional email lookup failed (already
      // reported to telemetry by the client). Signing every user out because
      // the Backend API is unreachable would turn a lookup outage into an
      // auth outage, so the identity is returned without an email.
      logger.warn(
        'Clerk user lookup failed; returning the verified user id without an email:',
        error,
      )
      return { userId: session.userId, email: undefined }
    }
    if (!user || user.banned) return null
    return { userId: session.userId, email: user.email }
  },
}
