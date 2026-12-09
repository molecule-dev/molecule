/**
 * Facebook OAuth verification for molecule.dev.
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
import type { HttpError } from '@molecule/api-http'
import { get, post } from '@molecule/api-http'
import type { OAuthVerifier } from '@molecule/api-oauth'

const logger = getLogger()

/** The OAuth server identifier for Facebook. */
export const serverName = `facebook` as const

/**
 * Strip client secrets, authorization codes, and access tokens from an error
 * before logging or rethrowing (CWE-532).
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

/** Default Facebook access-token endpoint. Overridable via `OAUTH_FACEBOOK_TOKEN_URL`. */
const DEFAULT_TOKEN_URL = `https://graph.facebook.com/oauth/access_token`
/** Default Facebook Graph user-info endpoint. Overridable via `OAUTH_FACEBOOK_USER_URL`. */
const DEFAULT_USER_URL = `https://graph.facebook.com/me?fields=id,name,email,picture.type(large)`

/**
 * Meta Graph API error subcodes for an affirmatively rejected authorization
 * code (expired, invalid, or already redeemed).
 */
const REJECTED_CODE_SUBCODES = new Set([36007, 36008, 36009])

/**
 * True when Facebook's token endpoint affirmatively rejected the authorization
 * code (HTTP 400 `invalid_grant` or `OAuthException` code 100 with a known
 * verification-code rejection subcode). Misconfigurations (bad app secret,
 * invalid client) return false so they still surface as 500 server faults.
 */
const isFacebookCodeRejection = (
  response: { status?: number; data?: unknown } | undefined,
): boolean => {
  if (!response || response.status !== 400 || !response.data || typeof response.data !== 'object') {
    return false
  }
  const err = (response.data as { error?: unknown }).error
  if (err === 'invalid_grant') return true
  if (err && typeof err === 'object') {
    const graphErr = err as { type?: string; code?: number; error_subcode?: number }
    if (
      graphErr.type === 'OAuthException' &&
      graphErr.code === 100 &&
      typeof graphErr.error_subcode === 'number' &&
      REJECTED_CODE_SUBCODES.has(graphErr.error_subcode)
    ) {
      return true
    }
  }
  return false
}

/**
 * Serializes params as `application/x-www-form-urlencoded`, dropping
 * `undefined`/empty values (RFC 6749 §4.1.3).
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
 * Verifies a Facebook OAuth authorization code and responds with normalized
 * `OAuthUserProps`, or `null` when Facebook affirmatively rejected the code.
 *
 * Endpoints can be overridden via `OAUTH_FACEBOOK_TOKEN_URL` and
 * `OAUTH_FACEBOOK_USER_URL` for testing (E2E mocks) or proxy deployments.
 *
 * @param code - The authorization code from the OAuth callback.
 * @param _codeVerifier - Unused; Facebook's confidential server-side flow uses `client_secret`.
 * @param redirectUri - The redirect URI used in the authorization request.
 * @returns Normalized `OAuthUserProps`, or `null` when Facebook rejected the code.
 */
export const verify: OAuthVerifier = async (
  code: string,
  _codeVerifier?: string,
  redirectUri?: string,
) => {
  let operation = 'exchangeCodeForTokens'
  let failureName = 'OAuthTransportError'
  let token: string | undefined
  try {
    const clientId = process.env.OAUTH_FACEBOOK_CLIENT_ID
    const clientSecret = process.env.OAUTH_FACEBOOK_CLIENT_SECRET
    if (!clientId || !clientSecret) {
      failureName = 'OAuthConfigurationError'
      throw new Error('The OAuth client ID and secret are required')
    }

    const tokenUrl = process.env.OAUTH_FACEBOOK_TOKEN_URL || DEFAULT_TOKEN_URL
    const userUrl = process.env.OAUTH_FACEBOOK_USER_URL || DEFAULT_USER_URL

    const body = formEncode({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri || process.env.APP_ORIGIN,
    })

    const response = await post<{
      access_token: string
      token_type: string
      expires_in?: number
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

    if (!token) {
      const failure = Object.assign(new Error('Token response contained no access token'), {
        name: 'OAuthResponseError',
      })
      trackBondFailure({ bond: 'oauth-facebook', operation, error: failure })
      logger.warn('Facebook OAuth token response had no access_token')
      return null
    }

    if (typeof token !== 'string' || !/^[\x21-\x7e]+$/u.test(token)) {
      throw new Error('Invalid OAuth access token')
    }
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
    if (!(typeof id === 'string' && id.trim())) {
      throw new Error('Facebook profile has no valid user ID')
    }

    const email =
      typeof oauthData.email === 'string' && oauthData.email ? oauthData.email : undefined

    const name = typeof oauthData.name === 'string' && oauthData.name ? oauthData.name : undefined

    const pictureData =
      oauthData.picture && typeof oauthData.picture === 'object'
        ? (oauthData.picture as { data?: { url?: unknown; is_silhouette?: unknown } }).data
        : undefined
    const avatar =
      pictureData &&
      pictureData.is_silhouette !== true &&
      typeof pictureData.url === 'string' &&
      pictureData.url
        ? pictureData.url
        : undefined

    return {
      username: `${email || id}@facebook`,
      name,
      avatar,
      email,
      // Meta's Graph `/me` endpoint does not expose an `email_verified` claim.
      // Per `@molecule/api-oauth`, report unverified rather than assuming verification.
      emailVerified: false,
      oauthServer: serverName,
      oauthId: id,
      oauthData,
    }
  } catch (error) {
    const rejection =
      error && typeof error === 'object' ? (error as Partial<HttpError>).response : undefined
    if (operation === 'exchangeCodeForTokens' && isFacebookCodeRejection(rejection)) {
      trackBondFailure({
        bond: 'oauth-facebook',
        operation,
        error: Object.assign(new Error('Authorization code rejected'), {
          name: 'OAuthGrantRejected',
        }),
      })
      logger.warn('Facebook OAuth code exchange rejected')
      return null
    }

    const safe = sanitizeError(error, [process.env.OAUTH_FACEBOOK_CLIENT_SECRET, code, token])
    trackBondFailure({
      bond: 'oauth-facebook',
      operation,
      error: Object.assign(new Error('OAuth provider request failed'), { name: failureName }),
    })
    logger.error('Facebook OAuth verify error:', safe.message)
    throw safe
  }
}
