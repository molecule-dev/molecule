/**
 * External authentication provider implementation using Auth0.
 *
 * Verifies Auth0-issued RS256 JWTs against the tenant's public signing keys —
 * the keys are PUBLIC, so verification requires NO secret, only the domain.
 *
 * @see https://auth0.com/docs/secure/tokens/access-tokens/validate-access-tokens
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the runtime
// registry is populated even when provider.js is imported directly (not
// through the package barrel).
import './secrets.js'

import type { ExternalAuthProvider, ExternalAuthUser } from '@molecule/api-external-auth'

import type { Auth0TokenClaims } from './types.js'
import { verifyAuth0Token } from './verify.js'

/**
 * Whether a verified token stands for a logged-in person rather than an
 * application. Auth0 signs machine tokens (client-credentials grant) with the
 * same keys and, for an authorized application, the same audience — they are
 * told apart by their claims: grant type `client-credentials`, a subject of
 * `<client id>@clients`, or a subject profile other than `user`.
 * @param token - The verified claims.
 * @returns `true` for a user's token.
 */
const isUserToken = ({ sub, claims }: Auth0TokenClaims): boolean => {
  if (claims.gty === 'client-credentials') return false
  if (claims.sub_profile !== undefined && claims.sub_profile !== 'user') return false
  // `azp` in Auth0's own token profile, `client_id` in the RFC 9068 profile.
  return ![claims.azp, claims.client_id].some(
    (clientId) => typeof clientId === 'string' && sub === `${clientId}@clients`,
  )
}

/**
 * External authentication provider backed by Auth0. Wire it at startup:
 * `setProvider(provider)` from `@molecule/api-external-auth`.
 *
 * `verifyUserToken()` resolves the user for a valid token of a logged-in
 * user, and `null` for anything else — including a valid machine token.
 * `email` is set only when the token carries an email Auth0 has verified.
 */
export const provider: ExternalAuthProvider = {
  async verifyUserToken(token: string): Promise<ExternalAuthUser | null> {
    const verified = await verifyAuth0Token(token)
    if (!verified || !isUserToken(verified)) return null
    return {
      userId: verified.sub,
      // An address nobody has proven they own is not the user's email: Auth0
      // lets people log in before they confirm it.
      email: verified.email_verified === true ? verified.email : undefined,
    }
  },
}
