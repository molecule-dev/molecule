/**
 * Slack OAuth (Sign in with Slack OpenID Connect) authorization-URL builder for molecule.dev.
 *
 * Builds the URL the user's browser is redirected to so Slack can authenticate
 * them via OpenID Connect and send back an authorization code
 * (`GET /users/oauth/:provider` → 302 to this URL).
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when authorize.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type { OAuthAuthorizeUrlBuilder } from '@molecule/api-oauth'

/** Default Slack OpenID Connect authorization endpoint. Overridable via `OAUTH_SLACK_AUTHORIZE_URL`. */
const DEFAULT_AUTHORIZE_URL = `https://slack.com/openid/connect/authorize`

/**
 * Builds the Slack OpenID Connect authorization URL for OAuth initiation
 * (`GET /users/oauth/:provider` 302s the browser here). Embeds this bond's
 * client id and OIDC scopes (`openid profile email` — matching what `verify`'s
 * `GET /api/openid.connect.userInfo` call reads: `sub`, `name`, `picture`,
 * `email`, and `email_verified`) plus the caller's CSRF `state` and PKCE S256
 * challenge.
 *
 * The authorize endpoint defaults to `https://slack.com/openid/connect/authorize`
 * and can be overridden via `OAUTH_SLACK_AUTHORIZE_URL` for proxies or E2E mock
 * OAuth servers.
 *
 * @param params - State, PKCE challenge, and optional redirect URI.
 * @returns The Slack authorize URL, or `null` when `OAUTH_SLACK_CLIENT_ID` is unset.
 */
export const getAuthorizeUrl: OAuthAuthorizeUrlBuilder = ({
  redirectUri,
  state,
  codeChallenge,
  codeChallengeMethod,
}) => {
  const clientId = process.env.OAUTH_SLACK_CLIENT_ID
  if (!clientId) {
    return null
  }
  if (typeof state !== 'string' || !state.trim()) throw new Error('OAuth state is required')
  const url = URL.parse(process.env.OAUTH_SLACK_AUTHORIZE_URL || DEFAULT_AUTHORIZE_URL)
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password)
    throw new Error('OAuth authorize endpoint requires HTTP or HTTPS')
  url.searchParams.set(`client_id`, clientId)
  if (redirectUri) {
    url.searchParams.set(`redirect_uri`, redirectUri)
  }
  url.searchParams.set(`response_type`, `code`)
  url.searchParams.set(`scope`, `openid profile email`)
  url.searchParams.set(`state`, state)
  if (codeChallenge) {
    url.searchParams.set(`code_challenge`, codeChallenge)
    url.searchParams.set(`code_challenge_method`, codeChallengeMethod ?? `S256`)
  }
  return url.toString()
}
