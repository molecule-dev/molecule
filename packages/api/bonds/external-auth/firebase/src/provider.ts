/**
 * External authentication provider implementation using Firebase Auth.
 *
 * Verifies Firebase ID tokens (RS256 JWTs) against Google's public signing
 * keys with `node:crypto` — no Firebase Admin SDK and no service account.
 *
 * @see https://firebase.google.com/docs/auth/admin/verify-id-tokens#verify_id_tokens_using_a_third-party_jwt_library
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { getLogger } from '@molecule/api-bond'
import type { ExternalAuthProvider, ExternalAuthUser } from '@molecule/api-external-auth'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { getFirebaseSigningKey, hasAccountLookup, lookupFirebaseAccount } from './client.js'
import { resolveSettings, state } from './state.js'
import { decodeIdToken, hasValidSignature, otherProjectOf, validateClaims } from './token.js'
import type { FirebaseAccount, FirebaseVerifiedToken } from './types.js'

const logger = getLogger()

/**
 * Says, once per process, that a genuine Firebase token was refused because it
 * belongs to another project. Without this a wrong `FIREBASE_PROJECT_ID` looks
 * exactly like every user holding a bad token: a wall of 401s and no cause.
 *
 * @param payload - The payload of a token whose signature is already verified.
 * @param projectId - The configured Firebase project ID.
 */
const warnOnProjectMismatch = (payload: Record<string, unknown>, projectId: string): void => {
  if (state.warnedProjectMismatch) return
  const otherProject = otherProjectOf(payload, projectId)
  if (!otherProject) return
  state.warnedProjectMismatch = true
  logger.warn(
    `Firebase ID token rejected: it was issued for project "${otherProject}" but ` +
      `FIREBASE_PROJECT_ID is "${projectId}". Set FIREBASE_PROJECT_ID to the projectId in the ` +
      "app's firebaseConfig. (Logged once.)",
  )
}

/**
 * Verifies a Firebase ID token and returns the verified identity with the
 * token's claims, or `null` when the token cannot be verified. Use it instead
 * of `provider.verifyUserToken()` when a route needs more than the user id:
 * `emailVerified`, custom claims, or the account record.
 *
 * A token is verified when it is an RS256 JWT signed by one of Google's
 * current keys, its `iss` and `aud` name `FIREBASE_PROJECT_ID`, its `sub` is a
 * UID of 1 to 128 characters, its `exp` is in the future and its `iat` and
 * `auth_time` are in the past. When `FIREBASE_WEB_API_KEY` is set, Identity
 * Toolkit must also still accept the token: a disabled or deleted account, or
 * a token revoked after it was issued, yields `null`.
 *
 * @param token - The raw Firebase ID token (no `Bearer ` prefix).
 * @returns The verified identity and claims, or `null` for an empty, malformed, forged,
 *   expired, wrong-project or revoked token.
 * @throws {Error} When `FIREBASE_PROJECT_ID` is not set.
 * @throws {FirebaseAuthApiError} When Google's key endpoint or Identity Toolkit fails —
 *   an outage is not a bad token, so it is never reported as `null`.
 */
export const verifyFirebaseIdToken = async (
  token: string,
): Promise<FirebaseVerifiedToken | null> => {
  if (typeof token !== 'string' || token.length === 0) return null
  const { projectId } = resolveSettings()
  if (!projectId) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of every user's valid token being refused.
    throw configNotConfiguredError('FIREBASE_PROJECT_ID', 'Firebase ID token verification')
  }

  const decoded = decodeIdToken(token)
  if (!decoded) return null
  const key = await getFirebaseSigningKey(decoded.kid)
  if (!key || !hasValidSignature(decoded, key)) return null
  const claims = validateClaims(decoded.payload, projectId, Date.now() / 1000)
  if (!claims) {
    warnOnProjectMismatch(decoded.payload, projectId)
    return null
  }

  let account: FirebaseAccount | undefined
  if (hasAccountLookup()) {
    const found = await lookupFirebaseAccount(token)
    if (!found || found.disabled || found.userId !== claims.sub) return null
    if (found.tokensValidAfter !== undefined && claims.auth_time < found.tokensValidAfter) {
      return null
    }
    account = found
  }

  return {
    userId: claims.sub,
    email: account ? account.email : claims.email,
    emailVerified: account ? account.emailVerified : claims.email_verified === true,
    claims,
    account,
  }
}

/**
 * External authentication provider backed by Firebase Auth. Wire it at
 * startup: `setProvider(provider)` from `@molecule/api-external-auth`.
 */
export const provider: ExternalAuthProvider = {
  async verifyUserToken(token: string): Promise<ExternalAuthUser | null> {
    const verified = await verifyFirebaseIdToken(token)
    return verified ? { userId: verified.userId, email: verified.email } : null
  },
}
