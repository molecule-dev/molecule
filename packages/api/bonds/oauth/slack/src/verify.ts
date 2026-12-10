/**
 * Slack OAuth (Sign in with Slack OpenID Connect) verification for molecule.dev.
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

/** The OAuth server identifier for Slack. */
export const serverName = `slack` as const

/**
 * Strip client secrets, authorization codes, verifiers, and tokens from an
 * error before logging or rethrowing (CWE-532).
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

/** Default Slack OpenID Connect token endpoint. Overridable via `OAUTH_SLACK_TOKEN_URL`. */
const DEFAULT_TOKEN_URL = `https://slack.com/api/openid.connect.token`
/** Default Slack OpenID Connect userInfo endpoint. Overridable via `OAUTH_SLACK_USER_URL`. */
const DEFAULT_USER_URL = `https://slack.com/api/openid.connect.userInfo`

/** Slack `openid.connect.token` error codes that indicate an invalid/expired authorization code. */
const GRANT_REJECTION_ERRORS = new Set(['invalid_grant', 'invalid_code', 'code_already_used'])
/** Slack `openid.connect.token` error codes that indicate misconfigured app credentials. */
const CLIENT_CONFIG_ERRORS = new Set(['invalid_client', 'invalid_client_id', 'bad_client_secret'])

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
 * Verifies a Slack OpenID Connect authorization code and responds with
 * normalized `OAuthUserProps`, or `null` when Slack affirmatively rejected
 * the authorization code (`invalid_grant`, `invalid_code`, or
 * `code_already_used` — returned either as HTTP 200 `{ ok: false }` or HTTP 400).
 *
 * Endpoints can be overridden via `OAUTH_SLACK_TOKEN_URL` and
 * `OAUTH_SLACK_USER_URL` for testing (E2E mocks) or proxy deployments.
 *
 * @param code - The authorization code from the OAuth callback.
 * @param codeVerifier - The PKCE code verifier (if PKCE was used).
 * @param redirectUri - The redirect URI used in the authorization request.
 * @returns Normalized `OAuthUserProps`, or `null` when Slack rejected the code.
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
    const clientId = process.env.OAUTH_SLACK_CLIENT_ID
    const clientSecret = process.env.OAUTH_SLACK_CLIENT_SECRET
    if (!clientId || !clientSecret) {
      failureName = 'OAuthConfigurationError'
      throw new Error('The OAuth client ID and secret are required')
    }

    const tokenUrl = process.env.OAUTH_SLACK_TOKEN_URL || DEFAULT_TOKEN_URL
    const userUrl = process.env.OAUTH_SLACK_USER_URL || DEFAULT_USER_URL

    const body = formEncode({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      code_verifier: codeVerifier,
      grant_type: `authorization_code`,
      redirect_uri: redirectUri || process.env.APP_ORIGIN,
    })

    const response = await post<{
      ok?: boolean
      error?: string
      access_token?: string
      token_type?: string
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
    const errorCode = typeof response.data.error === 'string' ? response.data.error : undefined
    if (response.data.ok === false && errorCode && CLIENT_CONFIG_ERRORS.has(errorCode)) {
      failureName = 'OAuthConfigurationError'
      throw new Error(`Slack OAuth configuration rejected: ${errorCode}`)
    }

    token = response.data.ok === false ? undefined : response.data.access_token

    if (!token) {
      const isGrantRejected = errorCode !== undefined && GRANT_REJECTION_ERRORS.has(errorCode)
      const failure = Object.assign(new Error('Token response contained no access token'), {
        name: isGrantRejected ? 'OAuthGrantRejected' : 'OAuthResponseError',
      })
      trackBondFailure({ bond: 'oauth-slack', operation, error: failure })
      logger.warn('Slack OAuth token response had no access_token', { error: errorCode })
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
    if (oauthData.ok === false) {
      throw new Error('Slack userInfo request was rejected')
    }

    const sub = Object.hasOwn(oauthData, 'sub') ? oauthData.sub : undefined
    if (!(typeof sub === 'string' && sub.trim())) {
      throw new Error('Slack profile has no valid user ID')
    }

    const email =
      typeof oauthData.email === 'string' && oauthData.email ? oauthData.email : undefined

    // Slack's `openid.connect.userInfo` exposes `email_verified: true` when the
    // workspace account's email has been verified. Trust only explicit `true`.
    const emailVerified = email !== undefined && oauthData.email_verified === true

    const fullNameFromParts = [oauthData.given_name, oauthData.family_name]
      .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
      .join(' ')
    const name =
      (typeof oauthData.name === 'string' && oauthData.name.trim() ? oauthData.name : undefined) ||
      fullNameFromParts ||
      undefined

    const avatar =
      (typeof oauthData.picture === 'string' && oauthData.picture
        ? oauthData.picture
        : undefined) ||
      (typeof oauthData['https://slack.com/user_image_512'] === 'string' &&
      oauthData['https://slack.com/user_image_512']
        ? oauthData['https://slack.com/user_image_512']
        : undefined) ||
      (typeof oauthData['https://slack.com/user_image_192'] === 'string' &&
      oauthData['https://slack.com/user_image_192']
        ? oauthData['https://slack.com/user_image_192']
        : undefined)

    const handle = email || name || sub

    return {
      username: `${handle}@slack`,
      name,
      avatar,
      email,
      emailVerified,
      oauthServer: serverName,
      oauthId: sub,
      oauthData,
    }
  } catch (error) {
    const rejection =
      error && typeof error === 'object' ? (error as Partial<HttpError>).response : undefined
    const rejectionCode = (rejection?.data as { error?: string } | null)?.error
    if (
      operation === 'exchangeCodeForTokens' &&
      rejection?.status === 400 &&
      typeof rejectionCode === 'string' &&
      GRANT_REJECTION_ERRORS.has(rejectionCode)
    ) {
      trackBondFailure({
        bond: 'oauth-slack',
        operation,
        error: Object.assign(new Error('Authorization code rejected'), {
          name: 'OAuthGrantRejected',
        }),
      })
      logger.warn('Slack OAuth code exchange rejected', { error: rejectionCode })
      return null
    }

    const safe = sanitizeError(error, [
      process.env.OAUTH_SLACK_CLIENT_SECRET,
      code,
      codeVerifier,
      token,
    ])
    trackBondFailure({
      bond: 'oauth-slack',
      operation,
      error: Object.assign(new Error('OAuth provider request failed'), { name: failureName }),
    })
    logger.error('Slack OAuth verify error:', safe.message)
    throw safe
  }
}
