/**
 * Facebook OAuth authorization-URL builder for molecule.dev.
 *
 * Builds the URL the user's browser is redirected to so Meta/Facebook can
 * authenticate them and send back an authorization code
 * (`GET /users/oauth/:provider` → 302 to this URL).
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when authorize.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type { OAuthAuthorizeUrlBuilder } from '@molecule/api-oauth'

/** Default Facebook authorization endpoint. Overridable via `OAUTH_FACEBOOK_AUTHORIZE_URL`. */
const DEFAULT_AUTHORIZE_URL = `https://www.facebook.com/dialog/oauth`

/**
 * Builds the Facebook Login authorization URL for OAuth initiation
 * (`GET /users/oauth/:provider` 302s the browser here). Embeds this bond's
 * client id and scopes (`email,public_profile`) plus the caller's CSRF
 * `state`.
 *
 * Standard confidential server-side Facebook Login authenticates the token
 * exchange with `client_secret` (PKCE is reserved for Meta's public-client
 * OIDC flow), so `codeChallenge` / `codeChallengeMethod` are accepted for
 * contract compatibility and deliberately omitted.
 *
 * @param params - State, optional redirect URI, and unused PKCE challenge params.
 * @returns The Facebook authorize URL, or `null` when `OAUTH_FACEBOOK_CLIENT_ID` is unset.
 */
export const getAuthorizeUrl: OAuthAuthorizeUrlBuilder = ({
  redirectUri,
  state,
  codeChallenge: _codeChallenge,
  codeChallengeMethod: _codeChallengeMethod,
}) => {
  const clientId = process.env.OAUTH_FACEBOOK_CLIENT_ID
  if (!clientId) {
    return null
  }
  if (typeof state !== 'string' || !state.trim()) throw new Error('OAuth state is required')
  const url = URL.parse(process.env.OAUTH_FACEBOOK_AUTHORIZE_URL || DEFAULT_AUTHORIZE_URL)
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password)
    throw new Error('OAuth authorize endpoint requires HTTP or HTTPS')
  url.searchParams.set(`client_id`, clientId)
  if (redirectUri) {
    url.searchParams.set(`redirect_uri`, redirectUri)
  }
  url.searchParams.set(`response_type`, `code`)
  url.searchParams.set(`scope`, `email,public_profile`)
  url.searchParams.set(`state`, state)
  return url.toString()
}
