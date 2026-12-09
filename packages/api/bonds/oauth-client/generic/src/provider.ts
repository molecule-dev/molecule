/**
 * Generic OAuth 2.0 client implementation of OAuthClientProvider.
 *
 * Uses the standard OAuth 2.0 authorization code flow with optional PKCE
 * support. All HTTP requests use Node.js built-in `fetch`. Compatible with
 * any OAuth 2.0 compliant provider (GitHub, Google, GitLab, etc.).
 *
 * @module
 */

import type {
  AuthorizationUrlOptions,
  OAuthClientProvider,
  OAuthConfig,
  OAuthTokens,
  RequestOptions,
  TokenExchangeOptions,
} from '@molecule/api-oauth-client'

import type { GenericOAuthConfig } from './types.js'

/**
 * Builds URL-encoded form body from a record.
 *
 * @param params - Key-value pairs to encode.
 * @returns URL-encoded string.
 */
const encodeForm = (params: Record<string, string>): string => {
  return Object.entries(params)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&')
}

/**
 * Validate an OAuth endpoint before sending credentials or redirecting a browser.
 * @param endpoint - The configured OAuth endpoint.
 * @returns A permitted HTTP or HTTPS URL.
 */
const oauthUrl = (endpoint: string): URL => {
  let url: URL
  try {
    url = new URL(endpoint)
  } catch (_error) {
    // eslint-disable-next-line preserve-caught-error -- Invalid URLs can include private configuration.
    throw new Error('The configured OAuth URL is invalid.')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('The configured OAuth URL must use HTTP or HTTPS without user info.')
  }
  return url
}

/**
 * Decode JSON without forwarding private response data into diagnostics.
 * @param response - The upstream HTTP response.
 * @param operation - The name of the OAuth operation.
 * @returns The parsed value.
 */
const readJson = async (response: Response, operation: string): Promise<unknown> => {
  try {
    return await response.json()
  } catch (_error) {
    // eslint-disable-next-line preserve-caught-error -- The parser error may include private response text.
    throw new Error(`OAuth ${operation} returned invalid JSON.`)
  }
}

/**
 * Parses a token response, handling both JSON and form-encoded responses.
 * @param response - The HTTP response.
 * @returns Parsed OAuth tokens.
 */
const parseTokenResponse = async (response: Response): Promise<OAuthTokens> => {
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
  const value = contentType.includes('application/json')
    ? await readJson(response, 'token exchange')
    : Object.fromEntries(new URLSearchParams(await response.text()))
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('OAuth token response reported an error.')
  }
  const data = value as Record<string, unknown>
  if (data.error) throw new Error('OAuth token response reported an error.')
  if (typeof data.access_token !== 'string' || !data.access_token) {
    throw new Error('OAuth token response is missing access_token.')
  }

  const tokens: OAuthTokens = {
    accessToken: data.access_token,
    tokenType: typeof data.token_type === 'string' && data.token_type ? data.token_type : 'Bearer',
  }
  if (typeof data.refresh_token === 'string' && data.refresh_token) {
    tokens.refreshToken = data.refresh_token
  }
  if (
    (typeof data.expires_in === 'number' || typeof data.expires_in === 'string') &&
    data.expires_in !== ''
  ) {
    const input = data.expires_in
    const seconds = typeof input === 'number' ? input : parseFloat(input)
    const expiry = new Date(Date.now() + seconds * 1000)
    if (
      !Number.isFinite(seconds) ||
      seconds < 0 ||
      !Number.isFinite(expiry.getTime()) ||
      Number(input) !== seconds
    ) {
      throw new Error('OAuth token response has invalid expiration.')
    }
    tokens.expiresIn = seconds
    tokens.expiresAt = expiry.toISOString()
  }
  if (typeof data.scope === 'string' && data.scope) tokens.scope = data.scope
  return tokens
}

/**
 * Creates a generic OAuth 2.0 client provider.
 *
 * @param config - Optional provider configuration.
 * @returns An `OAuthClientProvider` backed by standard OAuth 2.0 flows.
 */
export const createProvider = (config: GenericOAuthConfig = {}): OAuthClientProvider => {
  const timeout = config.timeout ?? 10_000
  const userAgent = config.userAgent ?? 'molecule-oauth-client/1.0'
  const clientAuthMethod = config.clientAuthMethod ?? 'body'
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new RangeError('OAuth timeout must be positive and finite')
  }
  if (clientAuthMethod !== 'body' && clientAuthMethod !== 'header') {
    throw new TypeError('OAuth client authentication must use body or header')
  }

  const request = async (
    operation: string,
    endpoint: string,
    options: RequestInit,
  ): Promise<Response> => {
    oauthUrl(endpoint)
    let response: Response
    try {
      response = await fetch(endpoint, {
        ...options,
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.ceil(timeout)),
      })
    } catch (error) {
      const errorType =
        error instanceof DOMException && ['TimeoutError', 'AbortError'].includes(error.name)
          ? error.name
          : error instanceof Error
            ? error.constructor.name
            : typeof error
      // eslint-disable-next-line preserve-caught-error -- Transport failures can carry credential-bearing URLs or headers.
      throw new Error(`OAuth ${operation} failed (${errorType}).`)
    }
    if (!response.ok) {
      // Releasing the upstream response must not surface its credentials or body.
      void response.body?.cancel().catch((_error) => undefined)
      throw new Error(`OAuth ${operation} failed (${response.status}).`)
    }
    return response
  }

  /**
   * Builds common headers for token requests.
   *
   * @param oauthConfig - The OAuth provider configuration.
   * @returns Headers object.
   */
  const buildTokenHeaders = (oauthConfig: OAuthConfig): Record<string, string> => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'User-Agent': userAgent,
    }

    if (clientAuthMethod === 'header') {
      const credentials = Buffer.from(
        `${oauthConfig.clientId}:${oauthConfig.clientSecret}`,
      ).toString('base64')
      headers['Authorization'] = `Basic ${credentials}`
    }

    return headers
  }

  return {
    getAuthorizationUrl(oauthConfig: OAuthConfig, options?: AuthorizationUrlOptions): string {
      const url = oauthUrl(oauthConfig.authorizationUrl)
      url.searchParams.set('client_id', oauthConfig.clientId)
      url.searchParams.set('redirect_uri', oauthConfig.redirectUri)
      url.searchParams.set('response_type', 'code')

      if (oauthConfig.scopes && oauthConfig.scopes.length > 0) {
        const delimiter = oauthConfig.scopeDelimiter ?? ' '
        url.searchParams.set('scope', oauthConfig.scopes.join(delimiter))
      }

      if (options?.state) {
        url.searchParams.set('state', options.state)
      }

      if (options?.codeChallenge) {
        url.searchParams.set('code_challenge', options.codeChallenge)
        url.searchParams.set('code_challenge_method', options.codeChallengeMethod ?? 'S256')
      }

      if (options?.additionalParams) {
        for (const [key, value] of Object.entries(options.additionalParams)) {
          url.searchParams.set(key, value)
        }
      }

      return url.toString()
    },

    async getToken(
      oauthConfig: OAuthConfig,
      code: string,
      options?: TokenExchangeOptions,
    ): Promise<OAuthTokens> {
      const params: Record<string, string> = {
        grant_type: 'authorization_code',
        code,
        redirect_uri: oauthConfig.redirectUri,
      }

      if (clientAuthMethod === 'body') {
        params.client_id = oauthConfig.clientId
        params.client_secret = oauthConfig.clientSecret
      }

      if (options?.codeVerifier) {
        params.code_verifier = options.codeVerifier
      }

      if (options?.additionalParams) {
        Object.assign(params, options.additionalParams)
      }

      const response = await request('token request', oauthConfig.tokenUrl, {
        method: 'POST',
        headers: buildTokenHeaders(oauthConfig),
        body: encodeForm(params),
      })
      return parseTokenResponse(response)
    },

    async refreshToken(oauthConfig: OAuthConfig, refreshTokenValue: string): Promise<OAuthTokens> {
      const params: Record<string, string> = {
        grant_type: 'refresh_token',
        refresh_token: refreshTokenValue,
      }

      if (clientAuthMethod === 'body') {
        params.client_id = oauthConfig.clientId
        params.client_secret = oauthConfig.clientSecret
      }

      const response = await request('refresh request', oauthConfig.tokenUrl, {
        method: 'POST',
        headers: buildTokenHeaders(oauthConfig),
        body: encodeForm(params),
      })
      return parseTokenResponse(response)
    },

    async request(tokens: OAuthTokens, url: string, options?: RequestOptions): Promise<unknown> {
      const method = options?.method ?? 'GET'
      const contentType = options?.contentType ?? 'application/json'

      const headers: Record<string, string> = {
        Authorization: `${tokens.tokenType} ${tokens.accessToken}`,
        'User-Agent': userAgent,
        ...options?.headers,
      }

      let body: string | undefined
      if (options?.body !== undefined) {
        headers['Content-Type'] = contentType
        body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
      }

      const response = await request('request', url, { method, headers, body })
      if (response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
        return readJson(response, 'resource request')
      }

      return response.text()
    },

    async revokeToken(oauthConfig: OAuthConfig, token: string): Promise<void> {
      if (!oauthConfig.revocationUrl) {
        throw new Error('Token revocation URL not configured for this provider.')
      }

      const params: Record<string, string> = { token }

      if (clientAuthMethod === 'body') {
        params.client_id = oauthConfig.clientId
        params.client_secret = oauthConfig.clientSecret
      }

      const response = await request('revocation', oauthConfig.revocationUrl, {
        method: 'POST',
        headers: buildTokenHeaders(oauthConfig),
        body: encodeForm(params),
      })
      // Revocation depends on status. Omit any private response content.
      await response.body?.cancel().catch((_error) => undefined)
    },
  }
}

/**
 * The provider implementation with default configuration.
 */
export const provider: OAuthClientProvider = createProvider()
