/**
 * Apple `/auth/token` interactions: exchange code for tokens and refresh
 * an access token.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when tokens.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { post } from '@molecule/api-http'

import { createAppleClientSecret } from './client-secret.js'
import { sanitizeError } from './error.js'
import type { AppleTokenResponse } from './types.js'

/** Apple token endpoint. */
export const APPLE_TOKEN_URL = `https://appleid.apple.com/auth/token` as const

const requireEnv = (name: string): string => {
  const value = process.env[name]

  if (!value) {
    throw new Error(`${name} is not configured.`)
  }

  return value
}

const buildClientSecret = (): string =>
  createAppleClientSecret({
    teamId: requireEnv(`OAUTH_APPLE_TEAM_ID`),
    clientId: requireEnv(`OAUTH_APPLE_CLIENT_ID`),
    keyId: requireEnv(`OAUTH_APPLE_KEY_ID`),
    privateKey: requireEnv(`OAUTH_APPLE_PRIVATE_KEY`),
  })

/** Exchanges a grant at Apple's token endpoint and removes credentials from errors. */
async function requestTokens(
  operation: 'exchangeCodeForTokens' | 'refreshAccessToken',
  grant: Record<string, string>,
): Promise<AppleTokenResponse> {
  const credentials: string[] = []
  let failureName = 'OAuthConfigurationError'
  try {
    const clientId = requireEnv('OAUTH_APPLE_CLIENT_ID')
    const clientSecret = buildClientSecret()
    credentials.push(clientSecret, grant.code ?? grant.refresh_token)
    const body = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...grant })
    failureName = 'OAuthTransportError'
    const { data } = await post<AppleTokenResponse>(APPLE_TOKEN_URL, body.toString(), {
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      redirect: 'error',
      timeout: 15_000,
    })
    failureName = 'OAuthResponseError'
    if (
      typeof data?.access_token !== 'string' ||
      !data.access_token ||
      (operation === 'exchangeCodeForTokens' &&
        (typeof data.id_token !== 'string' || !data.id_token))
    ) {
      throw new Error('Apple token response is missing credentials')
    }
    return data
  } catch (error) {
    const safe = sanitizeError(error, credentials)
    const response = (error as { response?: { status?: number; data?: { error?: string } } } | null)
      ?.response
    const rejected = response?.status === 400 && response.data?.error === 'invalid_grant'
    const diagnostic = new Error('Apple token request failed')
    diagnostic.name = rejected ? 'OAuthGrantRejected' : failureName
    trackBondFailure({ bond: 'oauth-apple', operation, error: diagnostic })
    if (operation === 'exchangeCodeForTokens' && rejected) {
      // Preserve the typed rejection for verify without carrying the HTTP request or token body.
      throw Object.assign(safe, { response: { status: 400, data: { error: 'invalid_grant' } } })
    }
    throw safe
  }
}

/**
 * Exchanges an authorization code for Apple-issued tokens.
 *
 * @param code - The authorization code from the OAuth callback.
 * @param redirectUri - The redirect URI used in the authorization request. Defaults to `APP_ORIGIN`.
 * @returns The token-exchange response, including `id_token` and (typically) a `refresh_token`.
 */
export const exchangeCodeForTokens = async (
  code: string,
  redirectUri?: string,
): Promise<AppleTokenResponse> => {
  return requestTokens('exchangeCodeForTokens', {
    code,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri || process.env.APP_ORIGIN || '',
  })
}

/**
 * Exchanges a refresh token for a fresh access token (and possibly a new id_token).
 *
 * @param refreshToken - The refresh token previously issued by Apple.
 * @returns The token-refresh response.
 */
export const refreshAccessToken = async (refreshToken: string): Promise<AppleTokenResponse> => {
  return requestTokens('refreshAccessToken', {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  })
}
