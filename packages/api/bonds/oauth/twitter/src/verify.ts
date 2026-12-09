/**
 * Twitter OAuth verification for molecule.dev.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when verify.js is imported directly
// (not through the package barrel).
import { validateHeaderValue } from 'node:http'

import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import { get, post } from '@molecule/api-http'
import type { OAuthVerifier } from '@molecule/api-oauth'

const logger = getLogger()

/** The OAuth server identifier for Twitter. */
export const serverName = `twitter` as const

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

/** Default X (Twitter) access-token endpoint. Overridable via `OAUTH_TWITTER_TOKEN_URL`. */
const DEFAULT_TOKEN_URL = `https://api.twitter.com/2/oauth2/token`
/** Default X (Twitter) user-info endpoint. Overridable via `OAUTH_TWITTER_USER_URL`. */
const DEFAULT_USER_URL = `https://api.twitter.com/2/users/me`

/**
 * Serializes params as `application/x-www-form-urlencoded`, dropping
 * `undefined`/empty values (mirroring what `JSON.stringify` used to drop
 * silently). RFC 6749 §4.1.3 requires the token-exchange body to be
 * form-encoded — X's docs mandate it, and `@molecule/api-http`'s default
 * client only form-encodes a request when the caller supplies an
 * already-encoded STRING body; an object body is always JSON-encoded.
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
 * Verifies a Twitter OAuth code and responds with OAuth-related user props.
 *
 * The token and user-info URLs default to api.twitter.com, but can be
 * overridden via `OAUTH_TWITTER_TOKEN_URL` and `OAUTH_TWITTER_USER_URL`
 * (pairing with `OAUTH_TWITTER_AUTHORIZE_URL` for E2E mock OAuth servers,
 * consistent with the github/gitlab/google bonds).
 *
 * @param code - The authorization code from the OAuth callback.
 * @param codeVerifier - The PKCE code verifier (if PKCE was used).
 * @param redirectUri - The redirect URI used in the authorization request.
 * @returns An `OAuthUserInfo` with the user's Twitter username, email, and OAuth ID — or `null` when X affirmatively rejected the code (expired/reused/forged), which the consumer surfaces as a 403.
 */
export const verify: OAuthVerifier = async (
  code: string,
  codeVerifier?: string,
  redirectUri?: string,
) => {
  let operation = 'exchangeCodeForTokens'
  let failureName = 'OAuthTransportError'
  let token: string | undefined
  const basicCredentials = Buffer.from(
    `${process.env.OAUTH_TWITTER_CLIENT_ID}:${process.env.OAUTH_TWITTER_CLIENT_SECRET}`,
  ).toString('base64')
  try {
    const tokenUrl = process.env.OAUTH_TWITTER_TOKEN_URL || DEFAULT_TOKEN_URL
    const userUrl = process.env.OAUTH_TWITTER_USER_URL || DEFAULT_USER_URL

    const body = formEncode({
      client_id: process.env.OAUTH_TWITTER_CLIENT_ID,
      code,
      code_verifier: codeVerifier,
      grant_type: `authorization_code`,
      redirect_uri: redirectUri || process.env.APP_ORIGIN,
    })
    const response = await post<{
      access_token: string
      token_type: string
      scope: string
    }>(tokenUrl, body, {
      headers: {
        Authorization: `Basic ${basicCredentials}`,
        accept: `application/json`,
        'content-type': `application/x-www-form-urlencoded`,
      },
      redirect: 'error',
      timeout: 15_000,
    })

    failureName = 'OAuthResponseError'
    token = response.data.access_token

    // Defensive: a 2xx token response without an `access_token` means the
    // exchange did not actually succeed — the provider rejected it in the
    // body. Per the `OAuthVerifier` contract return `null` (consumer responds
    // 403 "verification failed") instead of blundering on to `/2/users/me`
    // with `Bearer undefined` and surfacing X's 401 as a misleading 500.
    if (!token) {
      const code = (response.data as { error?: string }).error
      const failure = Object.assign(new Error('Token response contained no access token'), {
        name: code === 'invalid_grant' ? 'OAuthGrantRejected' : 'OAuthResponseError',
      })
      trackBondFailure({ bond: 'oauth-twitter', operation, error: failure })
      logger.warn('Twitter OAuth token response had no access_token')
      return null
    }

    if (typeof token !== 'string' || !/^[\x21-\x7e]+$/u.test(token))
      throw new Error('Invalid OAuth access token')
    validateHeaderValue('authorization', `Bearer ${token}`)
    operation = 'getUserInfo'
    failureName = 'OAuthTransportError'

    // X's `/2/users/me` returns only id/name/username by default — request the
    // profile `description` (bio) and `profile_image_url` (avatar) too.
    // Appended via URL so an env-override user URL (E2E mocks) keeps working;
    // an explicit `user.fields` in the override wins. A non-absolute override
    // falls back to the URL verbatim.
    let userUrlWithFields = userUrl
    try {
      const parsed = new URL(userUrl)
      if (!parsed.searchParams.has('user.fields')) {
        parsed.searchParams.set('user.fields', 'description,profile_image_url')
      }
      userUrlWithFields = parsed.toString()
    } catch (_error) {
      // Relative/unparseable override URL — use it verbatim rather than failing the flow.
    }

    const profile = await get<{ data: Record<string, unknown> }>(userUrlWithFields, {
      headers: {
        accept: `application/json`,
        authorization: `Bearer ${token}`,
      },
      redirect: 'error',
      timeout: 15_000,
    })

    failureName = 'OAuthResponseError'
    const oauthData = profile.data.data
    const id = Object.hasOwn(oauthData, 'id') ? oauthData.id : undefined
    if (!(typeof id === 'string' && id.trim())) {
      throw new Error('Twitter profile has no valid user ID')
    }

    return {
      username: `${typeof oauthData.username === 'string' && oauthData.username ? oauthData.username : id}@twitter`,
      // X's profile carries the display name as `name`, the bio as
      // `description`, and the avatar as `profile_image_url` (the latter two
      // requested via `user.fields` above). X serves the 48x48 `_normal`
      // variant by default; `_400x400` is the documented larger variant —
      // preferred over stripping the suffix (the full-size original is
      // unbounded, and consumers inline the image under a size cap).
      name: typeof oauthData.name === 'string' && oauthData.name ? oauthData.name : undefined,
      bio:
        typeof oauthData.description === 'string' && oauthData.description
          ? oauthData.description
          : undefined,
      avatar:
        typeof oauthData.profile_image_url === 'string'
          ? oauthData.profile_image_url.replace('_normal', '_400x400') || undefined
          : undefined,
      email: typeof oauthData.email === 'string' && oauthData.email ? oauthData.email : undefined,
      // Twitter's OAuth2 `/users/me` does not return an email-verification
      // signal (and typically no email at all without the legacy elevated
      // access). We cannot affirm mailbox ownership, so report unverified —
      // the conservative, safe default.
      emailVerified: false,
      oauthServer: serverName,
      oauthId: String(id),
      oauthData,
    }
  } catch (error) {
    // X's token endpoint responds HTTP 400 for a rejected authorization code —
    // the provider AFFIRMATIVELY rejecting the code (forged/expired/reused), a
    // client-side failure rather than an infrastructure fault. X reports it as
    // `invalid_request` with a "Value passed for the authorization code was
    // invalid, or expired." description (rather than the RFC 6749
    // `invalid_grant`) — handle both. The `error_description` guard keeps
    // genuinely-malformed requests (e.g. a missing parameter — a bug in our
    // request) on the throw path. Per the `OAuthVerifier` contract return
    // `null` (consumer responds 403 "verification failed") instead of
    // throwing, which would misreport it as a 500.
    const response = (error as { response?: { status?: number; data?: unknown } } | null)?.response
    if (operation === 'exchangeCodeForTokens' && response?.status === 400) {
      const data = (response.data ?? {}) as { error?: string; error_description?: unknown }
      const isRejectedCode =
        data.error === 'invalid_grant' ||
        (data.error === 'invalid_request' &&
          /authorization code/i.test(String(data.error_description ?? '')))
      if (isRejectedCode) {
        trackBondFailure({
          bond: 'oauth-twitter',
          operation,
          error: Object.assign(new Error('Authorization code rejected'), {
            name: 'OAuthGrantRejected',
          }),
        })
        logger.warn('Twitter OAuth code exchange rejected', { error: data.error })
        return null
      }
    }

    const safe = sanitizeError(error, [
      process.env.OAUTH_TWITTER_CLIENT_SECRET,
      code,
      codeVerifier,
      token,
      basicCredentials,
    ])
    trackBondFailure({
      bond: 'oauth-twitter',
      operation,
      error: Object.assign(new Error('OAuth provider request failed'), { name: failureName }),
    })
    logger.error('Twitter OAuth verify error:', safe.message)
    throw safe
  }
}
