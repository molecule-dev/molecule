/**
 * Discord OAuth authorization-URL builder for molecule.dev.
 *
 * Builds the URL the user's browser is redirected to so Discord can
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

/** Default Discord authorization endpoint. Overridable via `OAUTH_DISCORD_AUTHORIZE_URL`. */
const DEFAULT_AUTHORIZE_URL = `https://discord.com/oauth2/authorize`

/**
 * Builds the Discord authorization URL for OAuth initiation
 * (`GET /users/oauth/:provider` 302s the browser here). Embeds this bond's
 * client id and scopes (`identify email` — exactly what `verify`'s
 * `GET /api/users/@me` call reads: `id`, `username`, `global_name`,
 * `avatar`, `email`, and `verified`) plus the caller's CSRF `state` and
 * PKCE S256 challenge.
 *
 * The authorize endpoint defaults to `https://discord.com/oauth2/authorize`
 * and can be overridden via `OAUTH_DISCORD_AUTHORIZE_URL` for proxies or
 * E2E mock OAuth servers.
 *
 * @param params - State, PKCE challenge, and optional redirect URI.
 * @returns The Discord authorize URL, or `null` when `OAUTH_DISCORD_CLIENT_ID` is unset.
 */
export const getAuthorizeUrl: OAuthAuthorizeUrlBuilder = ({
  redirectUri,
  state,
  codeChallenge,
  codeChallengeMethod,
}) => {
  const clientId = process.env.OAUTH_DISCORD_CLIENT_ID
  if (!clientId) {
    return null
  }
  if (typeof state !== 'string' || !state.trim()) throw new Error('OAuth state is required')
  const url = URL.parse(process.env.OAUTH_DISCORD_AUTHORIZE_URL || DEFAULT_AUTHORIZE_URL)
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password)
    throw new Error('OAuth authorize endpoint requires HTTP or HTTPS')
  url.searchParams.set(`client_id`, clientId)
  if (redirectUri) {
    url.searchParams.set(`redirect_uri`, redirectUri)
  }
  url.searchParams.set(`response_type`, `code`)
  url.searchParams.set(`scope`, `identify email`)
  url.searchParams.set(`state`, state)
  if (codeChallenge) {
    url.searchParams.set(`code_challenge`, codeChallenge)
    url.searchParams.set(`code_challenge_method`, codeChallengeMethod ?? `S256`)
  }
  return url.toString()
}
