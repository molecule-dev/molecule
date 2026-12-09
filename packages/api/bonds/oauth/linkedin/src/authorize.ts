/**
 * LinkedIn OAuth (OpenID Connect) authorization-URL builder for molecule.dev.
 *
 * Builds the URL the user's browser is redirected to so LinkedIn can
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

/** Default LinkedIn authorization endpoint. Overridable via `OAUTH_LINKEDIN_AUTHORIZE_URL`. */
const DEFAULT_AUTHORIZE_URL = `https://www.linkedin.com/oauth/v2/authorization`

/**
 * Builds the LinkedIn OpenID Connect authorization URL for OAuth initiation
 * (`GET /users/oauth/:provider` 302s the browser here). Embeds this bond's
 * client id and OIDC scopes (`openid profile email` — matching LinkedIn's
 * "Sign In with LinkedIn using OpenID Connect" product) plus the caller's
 * CSRF `state`.
 *
 * LinkedIn restricts PKCE (`code_challenge`) to explicitly approved native
 * mobile clients and rejects it on standard confidential web apps; this
 * builder accepts `codeChallenge` / `codeChallengeMethod` for contract
 * compatibility and deliberately does not emit them.
 *
 * @param params - State, optional redirect URI, and unused PKCE challenge params.
 * @returns The LinkedIn authorize URL, or `null` when `OAUTH_LINKEDIN_CLIENT_ID` is unset.
 */
export const getAuthorizeUrl: OAuthAuthorizeUrlBuilder = ({
  redirectUri,
  state,
  codeChallenge: _codeChallenge,
  codeChallengeMethod: _codeChallengeMethod,
}) => {
  const clientId = process.env.OAUTH_LINKEDIN_CLIENT_ID
  if (!clientId) {
    return null
  }
  if (typeof state !== 'string' || !state.trim()) throw new Error('OAuth state is required')
  const url = URL.parse(process.env.OAUTH_LINKEDIN_AUTHORIZE_URL || DEFAULT_AUTHORIZE_URL)
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password)
    throw new Error('OAuth authorize endpoint requires HTTP or HTTPS')
  url.searchParams.set(`response_type`, `code`)
  url.searchParams.set(`client_id`, clientId)
  if (redirectUri) {
    url.searchParams.set(`redirect_uri`, redirectUri)
  }
  url.searchParams.set(`scope`, `openid profile email`)
  url.searchParams.set(`state`, state)
  return url.toString()
}
