/**
 * GitLab OAuth provider implementation.
 *
 * ## Setup
 *
 * 1. Log into [GitLab](https://gitlab.com) (or sign up).
 *
 * 2. Open the [GitLab OAuth Apps](https://gitlab.com/oauth/applications) page found under "User Settings -> Applications".
 *
 * 3. Create a new OAuth app.
 *
 * 4. Fill out your app's information. You can create an OAuth app for development and another for production.
 *
 *     - For development, your "Redirect URI" should be your app's local development origin, e.g. `http://localhost:3000`.
 *
 *     - For production, your "Redirect URI" should be your app's production development origin, e.g. `https://app.your-app.com`. This should typically match your API's `APP_ORIGIN` environment variable.
 *
 * 5. Uncheck the "Expire access tokens" option if you need to access user data indefinitely.
 *
 * 6. Check the "read_user" scope, at a minimum.
 *
 * 7. Click the "Save application" button.
 *
 * 8. You should be taken to the OAuth app's page with the client ID (i.e., "Application ID") and a button to copy the client secret.
 *
 *     8.1. Set the client ID to your API's `OAUTH_GITLAB_CLIENT_ID` environment variable and your app's `REACT_APP_OAUTH_GITLAB_CLIENT_ID` environment variable.
 *
 *     8.2. Generate a client secret and set it to your API's `OAUTH_GITLAB_CLIENT_SECRET` environment variable.
 *
 * 9. Click the "Continue" button.
 *
 * 10. Restart your API and/or rebuild your app so that they have the environment variables.
 *
 * > **Your users should now be able to log in via GitLab!**
 *
 * ### Self-managed GitLab
 *
 * The bond defaults to GitLab.com endpoints. For a self-managed GitLab
 * instance (or an E2E mock OAuth server), override the initiation and
 * verification endpoints via the `OAUTH_GITLAB_AUTHORIZE_URL`,
 * `OAUTH_GITLAB_TOKEN_URL`, and `OAUTH_GITLAB_USER_URL` environment
 * variables.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import { validateHeaderValue } from 'node:http'

import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import { get, post } from '@molecule/api-http'
import type { OAuthAuthorizeUrlBuilder, OAuthVerifier } from '@molecule/api-oauth'

const logger = getLogger()

/** The OAuth server identifier for GitLab. */
export const serverName = `gitlab` as const

/**
 * Strip client secrets and authorization codes from an error before logging
 * or rethrowing, so a failed token/user-info exchange never emits the OAuth
 * `client_secret` (or `code`) to logs (CWE-532). Returns a new, redacted error
 * carrying only the (scrubbed) message and the response status.
 *
 * @param error - The original error.
 * @param secrets - Sensitive strings to redact (`undefined` entries ignored).
 * @returns A sanitized error suitable for logging or surfacing.
 */
const sanitizeError = (error: unknown, secrets: Array<string | undefined>): Error => {
  const message = error instanceof Error ? error.message : String(error)
  const values = new Set<string>()
  for (const secret of secrets) {
    if (typeof secret !== 'string' || !secret) continue
    values.add(secret)
    values.add(new URLSearchParams({ v: secret }).toString().slice(2))
  }
  const ordered = [...values].sort((a, b) => b.length - a.length)
  const marker = ordered.some((value) => '[REDACTED]'.includes(value)) ? '' : '[REDACTED]'
  let redacted = message
  for (const value of ordered) redacted = redacted.replaceAll(value, marker)
  const sanitized = new Error(redacted)
  if (error && typeof error === 'object') {
    const maybeResponse = (error as { response?: { status?: number } }).response
    if (maybeResponse && typeof maybeResponse.status === 'number') {
      ;(sanitized as Error & { status?: number }).status = maybeResponse.status
    }
  }
  return sanitized
}

/** Default GitLab access-token endpoint. Overridable via `OAUTH_GITLAB_TOKEN_URL`. */
const DEFAULT_TOKEN_URL = `https://gitlab.com/oauth/token`
/** Default GitLab user-info endpoint. Overridable via `OAUTH_GITLAB_USER_URL`. */
const DEFAULT_USER_URL = `https://gitlab.com/api/v4/user`
/** Default GitLab authorization endpoint. Overridable via `OAUTH_GITLAB_AUTHORIZE_URL`. */
const DEFAULT_AUTHORIZE_URL = `https://gitlab.com/oauth/authorize`

/**
 * Serializes params as `application/x-www-form-urlencoded`, dropping
 * `undefined`/empty values (mirroring what `JSON.stringify` used to drop
 * silently). RFC 6749 §4.1.3 requires the token-exchange body to be
 * form-encoded — Doorkeeper (GitLab's OAuth provider) expects it, and
 * `@molecule/api-http`'s default client only form-encodes a request when the
 * caller supplies an already-encoded STRING body; an object body is always
 * JSON-encoded.
 *
 * @param record - The token-request parameters to encode.
 * @returns The `application/x-www-form-urlencoded` request body.
 */
const formEncode = (record: Record<string, string | undefined>): string => {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === 'string' && value.length > 0) {
      params.append(key, value)
    }
  }
  return params.toString()
}

/**
 * Builds the GitLab authorization URL for OAuth initiation
 * (`GET /users/oauth/:provider` 302s the browser here). Embeds this bond's
 * client id and scope (`read_user` — exactly what `verify`'s
 * `GET /api/v4/user` call requires) plus the caller's CSRF `state` and PKCE
 * S256 challenge, so no consumer hardcodes GitLab knowledge. The authorize
 * endpoint defaults to GitLab.com but can be overridden via
 * `OAUTH_GITLAB_AUTHORIZE_URL` for self-managed GitLab instances.
 *
 * @param params - State, PKCE challenge, and optional redirect URI.
 * @returns The GitLab authorize URL, or `null` when `OAUTH_GITLAB_CLIENT_ID` is unset.
 */
export const getAuthorizeUrl: OAuthAuthorizeUrlBuilder = ({
  redirectUri,
  state,
  codeChallenge,
  codeChallengeMethod,
}) => {
  const clientId = process.env.OAUTH_GITLAB_CLIENT_ID
  if (!clientId) {
    return null
  }
  if (typeof state !== 'string' || !state.trim()) throw new Error('OAuth state is required')
  const url = URL.parse(process.env.OAUTH_GITLAB_AUTHORIZE_URL || DEFAULT_AUTHORIZE_URL)
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password)
    throw new Error('OAuth authorize endpoint requires HTTP or HTTPS')
  url.searchParams.set(`client_id`, clientId)
  if (redirectUri) {
    url.searchParams.set(`redirect_uri`, redirectUri)
  }
  url.searchParams.set(`response_type`, `code`)
  url.searchParams.set(`state`, state)
  url.searchParams.set(`scope`, `read_user`)
  if (codeChallenge) {
    url.searchParams.set(`code_challenge`, codeChallenge)
    url.searchParams.set(`code_challenge_method`, codeChallengeMethod ?? `S256`)
  }
  return url.toString()
}

/**
 * Verifies a GitLab OAuth code and responds with OAuth-related user props.
 *
 * The token and user-info URLs default to GitLab.com, but can be overridden
 * via `OAUTH_GITLAB_TOKEN_URL` and `OAUTH_GITLAB_USER_URL` for self-managed
 * GitLab deployments or E2E mock servers.
 *
 * @param code - The authorization code from the OAuth callback.
 * @param codeVerifier - The PKCE code verifier (if PKCE was used).
 * @param redirectUri - The redirect URI used in the authorization request.
 * @returns An `OAuthUserInfo` with the user's GitLab username, email, and OAuth ID.
 */
export const verify: OAuthVerifier = async (
  code: string,
  codeVerifier?: string,
  redirectUri?: string,
) => {
  let operation = 'exchangeCodeForTokens'
  let failureName = 'OAuthTransportError'
  let token: string | undefined
  try {
    const tokenUrl = process.env.OAUTH_GITLAB_TOKEN_URL || DEFAULT_TOKEN_URL
    const userUrl = process.env.OAUTH_GITLAB_USER_URL || DEFAULT_USER_URL
    const clientId = process.env.OAUTH_GITLAB_CLIENT_ID
    const clientSecret = process.env.OAUTH_GITLAB_CLIENT_SECRET
    if (!clientId || !clientSecret) throw new Error('The OAuth client ID and secret are required.')

    const body = formEncode({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      code_verifier: codeVerifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri || process.env.APP_ORIGIN,
    })
    const response = await post<{
      access_token: string
      token_type: string
      scope: string
    }>(tokenUrl, body, {
      headers: {
        accept: `application/json`,
        'content-type': `application/x-www-form-urlencoded`,
      },
      redirect: 'error',
      timeout: 15_000,
    })

    failureName = 'OAuthResponseError'
    token = response.data.access_token

    // Defensive: a 2xx token response with no `access_token` means the
    // exchange did not actually succeed. Per the `OAuthVerifier` contract
    // that is a rejected code (`null` → consumer responds 403), never a
    // reason to blunder on and hit the user endpoint with `Bearer undefined`
    // (which would surface GitLab's 401 as a misleading 500).
    if (!token) {
      const code = (response.data as { error?: string }).error
      const failure = Object.assign(new Error('Token response contained no access token'), {
        name: code === 'invalid_grant' ? 'OAuthGrantRejected' : 'OAuthResponseError',
      })
      trackBondFailure({ bond: 'oauth-gitlab', operation, error: failure })
      logger.warn('GitLab OAuth token response had no access_token')
      return null
    }

    if (typeof token !== 'string' || !/^[\x21-\x7e]+$/u.test(token))
      throw new Error('Invalid OAuth access token')
    validateHeaderValue('authorization', `Bearer ${token}`)
    operation = 'getUserInfo'
    failureName = 'OAuthTransportError'

    const { data: oauthData } = await get<Record<string, unknown>>(userUrl, {
      headers: {
        accept: `application/json`,
        authorization: `Bearer ${token}`,
      },
      redirect: 'error',
      timeout: 15_000,
    })

    failureName = 'OAuthResponseError'
    const id = Object.hasOwn(oauthData, 'id') ? oauthData.id : undefined
    if (
      !(typeof id === 'number' && Number.isSafeInteger(id) && id > 0) &&
      !(typeof id === 'string' && id.trim())
    ) {
      throw new Error('GitLab profile has no valid user ID')
    }

    const email =
      typeof oauthData.email === 'string' && oauthData.email ? oauthData.email : undefined

    // GitLab's `/user` (current user) endpoint exposes `confirmed_at` — the
    // timestamp the account's primary email was confirmed. A confirmed primary
    // email means GitLab verified mailbox ownership. Treat only a present
    // `confirmed_at` as verified; absent means unverified (the safe default,
    // e.g. self-hosted instances with email confirmation disabled).
    const confirmedAt = oauthData.confirmed_at
    const confirmationDay = typeof confirmedAt === 'string' ? confirmedAt.slice(0, 10) : ''
    const calendarDay = new Date(`${confirmationDay}T00:00:00Z`)
    const emailVerified =
      email !== undefined &&
      typeof confirmedAt === 'string' &&
      /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.test(
        confirmedAt,
      ) &&
      Number.isFinite(Date.parse(confirmedAt)) &&
      !confirmationDay.startsWith('0000-') &&
      Number.isFinite(calendarDay.getTime()) &&
      calendarDay.toISOString().slice(0, 10) === confirmationDay

    return {
      username: `${typeof oauthData.username === 'string' && oauthData.username ? oauthData.username : id}@gitlab`,
      // GitLab's `/user` profile carries the display name, bio, and avatar
      // URL directly — capture them so account creation persists a real profile.
      name: typeof oauthData.name === 'string' && oauthData.name ? oauthData.name : undefined,
      bio: typeof oauthData.bio === 'string' && oauthData.bio ? oauthData.bio : undefined,
      avatar:
        typeof oauthData.avatar_url === 'string' && oauthData.avatar_url
          ? oauthData.avatar_url
          : undefined,
      email,
      emailVerified,
      oauthServer: serverName,
      oauthId: String(id),
      oauthData,
    }
  } catch (error) {
    // GitLab's token endpoint (Doorkeeper) responds HTTP 400 with
    // `{ "error": "invalid_grant" }` for a bad/expired/reused authorization
    // code — the provider AFFIRMATIVELY rejecting the code (a client-side
    // failure, not an infrastructure fault). Per the `OAuthVerifier`
    // contract return `null` (consumer responds 403 "verification failed")
    // instead of throwing, which would misreport it as a 500.
    const response = (error as { response?: { status?: number; data?: unknown } } | null)?.response
    if (operation === 'exchangeCodeForTokens' && response?.status === 400) {
      const providerError = (response.data as { error?: string } | undefined)?.error
      if (providerError === 'invalid_grant') {
        trackBondFailure({
          bond: 'oauth-gitlab',
          operation,
          error: Object.assign(new Error('Authorization code rejected'), {
            name: 'OAuthGrantRejected',
          }),
        })
        logger.warn('GitLab OAuth code exchange rejected', { error: providerError })
        return null
      }
    }

    const safe = sanitizeError(error, [
      process.env.OAUTH_GITLAB_CLIENT_SECRET,
      code,
      codeVerifier,
      token,
    ])
    trackBondFailure({
      bond: 'oauth-gitlab',
      operation,
      error: Object.assign(new Error('OAuth provider request failed'), { name: failureName }),
    })
    logger.error('GitLab OAuth verify error:', safe.message)
    throw safe
  }
}
