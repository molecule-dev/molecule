/**
 * LinkedIn OAuth (OpenID Connect) verification for molecule.dev.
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

/** The OAuth server identifier for LinkedIn. */
export const serverName = `linkedin` as const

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

/** Default LinkedIn access-token endpoint. Overridable via `OAUTH_LINKEDIN_TOKEN_URL`. */
const DEFAULT_TOKEN_URL = `https://www.linkedin.com/oauth/v2/accessToken`
/** Default LinkedIn OIDC userinfo endpoint. Overridable via `OAUTH_LINKEDIN_USER_URL`. */
const DEFAULT_USER_URL = `https://api.linkedin.com/v2/userinfo`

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
 * Verifies a LinkedIn OAuth authorization code and responds with normalized
 * `OAuthUserProps`, or `null` when LinkedIn affirmatively rejected the code
 * (HTTP 400 `invalid_grant`).
 *
 * Endpoints can be overridden via `OAUTH_LINKEDIN_TOKEN_URL` and
 * `OAUTH_LINKEDIN_USER_URL` for testing (E2E mocks) or proxy deployments.
 *
 * @param code - The authorization code from the OAuth callback.
 * @param _codeVerifier - Unused; LinkedIn restricts PKCE to approved native clients.
 * @param redirectUri - The redirect URI used in the authorization request.
 * @returns Normalized `OAuthUserProps`, or `null` when LinkedIn rejected the code.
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
    const clientId = process.env.OAUTH_LINKEDIN_CLIENT_ID
    const clientSecret = process.env.OAUTH_LINKEDIN_CLIENT_SECRET
    if (!clientId || !clientSecret) {
      failureName = 'OAuthConfigurationError'
      throw new Error('The OAuth client ID and secret are required')
    }

    const tokenUrl = process.env.OAUTH_LINKEDIN_TOKEN_URL || DEFAULT_TOKEN_URL
    const userUrl = process.env.OAUTH_LINKEDIN_USER_URL || DEFAULT_USER_URL

    const body = formEncode({
      grant_type: `authorization_code`,
      code,
      redirect_uri: redirectUri || process.env.APP_ORIGIN,
      client_id: clientId,
      client_secret: clientSecret,
    })

    const response = await post<{
      access_token: string
      expires_in?: number
      scope?: string
      id_token?: string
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
      const errorCode = (response.data as { error?: string }).error
      const failure = Object.assign(new Error('Token response contained no access token'), {
        name: errorCode === 'invalid_grant' ? 'OAuthGrantRejected' : 'OAuthResponseError',
      })
      trackBondFailure({ bond: 'oauth-linkedin', operation, error: failure })
      logger.warn('LinkedIn OAuth token response had no access_token')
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
    const id = Object.hasOwn(oauthData, 'sub') ? oauthData.sub : undefined
    if (!(typeof id === 'string' && id.trim())) {
      throw new Error('LinkedIn profile has no valid user ID')
    }

    const email =
      typeof oauthData.email === 'string' && oauthData.email ? oauthData.email : undefined

    const name =
      (typeof oauthData.name === 'string' && oauthData.name) ||
      [oauthData.given_name, oauthData.family_name]
        .filter((part) => typeof part === 'string' && part)
        .join(' ')
        .trim() ||
      undefined

    const emailVerified = email !== undefined && oauthData.email_verified === true

    return {
      username: `${email || id}@linkedin`,
      name,
      avatar:
        typeof oauthData.picture === 'string' && oauthData.picture ? oauthData.picture : undefined,
      email,
      emailVerified,
      oauthServer: serverName,
      oauthId: id,
      oauthData,
    }
  } catch (error) {
    const rejection =
      error && typeof error === 'object' ? (error as Partial<HttpError>).response : undefined
    if (
      operation === 'exchangeCodeForTokens' &&
      rejection?.status === 400 &&
      (rejection.data as { error?: string } | null)?.error === 'invalid_grant'
    ) {
      trackBondFailure({
        bond: 'oauth-linkedin',
        operation,
        error: Object.assign(new Error('Authorization code rejected'), {
          name: 'OAuthGrantRejected',
        }),
      })
      logger.warn('LinkedIn OAuth code exchange rejected', { error: 'invalid_grant' })
      return null
    }

    const safe = sanitizeError(error, [process.env.OAUTH_LINKEDIN_CLIENT_SECRET, code, token])
    trackBondFailure({
      bond: 'oauth-linkedin',
      operation,
      error: Object.assign(new Error('OAuth provider request failed'), { name: failureName }),
    })
    logger.error('LinkedIn OAuth verify error:', safe.message)
    throw safe
  }
}
