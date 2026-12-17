/**
 * Auth0 Management API client: exchanges the Machine to Machine credentials
 * for a Management API token (`POST /oauth/token`, client-credentials grant)
 * and sends authorized requests to `/api/v2`.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// "not configured" errors below can name where to get the missing value.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import { asString, isRecord, reportFailure, sendRequest } from './request.js'
import { clearCaches, type ManagementTokenCache, refresh, resolveSettings, state } from './state.js'
import { Auth0ApiError } from './transport.js'
import type {
  Auth0ManagementClient,
  Auth0ManagementRequestOptions,
  Auth0ManagementUser,
} from './types.js'

/** A cached token stops being reused this long before Auth0 expires it, in seconds. */
const TOKEN_EXPIRY_MARGIN_SECONDS = 60

/** What a "not configured" error says is unavailable. */
const CAPABILITY = 'the Auth0 Management API'

/**
 * Everything one Management API call needs, resolved when the call is made.
 */
interface ManagementContext {
  /** Where requests are sent, without a trailing slash. */
  baseUrl: string
  /** The audience the token is requested for. */
  audience: string
  /** Client id of the Machine to Machine application. */
  clientId: string
  /** Client secret of the Machine to Machine application. */
  clientSecret: string
}

/**
 * Reads the Management API configuration, naming the first missing value.
 * @returns The resolved configuration.
 * @throws {Error} When the domain, client id or client secret is not configured (tagged 503 `config.notConfigured`).
 */
const resolveContext = (): ManagementContext => {
  const { domain, baseUrl, managementAudience, clientId, clientSecret } = resolveSettings()
  if (!domain || !baseUrl || !managementAudience) {
    throw configNotConfiguredError('AUTH0_DOMAIN', CAPABILITY)
  }
  if (!clientId) throw configNotConfiguredError('AUTH0_CLIENT_ID', CAPABILITY)
  if (!clientSecret) throw configNotConfiguredError('AUTH0_CLIENT_SECRET', CAPABILITY)
  return { baseUrl, audience: managementAudience, clientId, clientSecret }
}

/**
 * Exchanges the client credentials for a Management API token.
 * @param context - The resolved configuration.
 * @param key - What the token is cached under.
 * @returns The token and when to stop reusing it.
 * @throws {Auth0ApiError} When Auth0 refuses the credentials or returns no token.
 */
const exchangeToken = (context: ManagementContext, key: string): Promise<ManagementTokenCache> =>
  reportFailure('getManagementToken', async () => {
    const { status, body } = await sendRequest(`${context.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credentials',
        client_id: context.clientId,
        client_secret: context.clientSecret,
        audience: context.audience,
      }),
    })
    const fields = isRecord(body) ? body : {}
    const accessToken = asString(fields.access_token)
    if (!accessToken) {
      throw new Auth0ApiError({
        status,
        code: 'invalid_response',
        message: 'the token response has no access_token',
      })
    }
    const lifetime =
      typeof fields.expires_in === 'number' && Number.isFinite(fields.expires_in)
        ? fields.expires_in
        : 0
    return {
      key,
      accessToken,
      expiresAt: Date.now() + Math.max(0, lifetime - TOKEN_EXPIRY_MARGIN_SECONDS) * 1000,
    }
  })

/**
 * Returns a Management API token: the cached one while it is valid for the
 * current configuration, otherwise a freshly exchanged one.
 * @param context - The resolved configuration.
 * @returns The bearer token.
 */
const getAccessToken = async (context: ManagementContext): Promise<string> => {
  const key = [context.baseUrl, context.audience, context.clientId].join('\n')
  const cached = state.managementToken.value
  if (cached?.key === key && Date.now() < cached.expiresAt) return cached.accessToken
  const token = await refresh(state.managementToken, key, () => exchangeToken(context, key))
  return token.accessToken
}

/**
 * Builds the URL of a Management API resource, refusing a path that would
 * leave `/api/v2` once the URL is normalized (`..` segments, backslashes).
 * @param baseUrl - Where requests are sent.
 * @param path - The path below `/api/v2`.
 * @param query - Query-string parameters.
 * @returns The absolute URL.
 * @throws {TypeError} When `path` is not a plain path below `/api/v2`.
 */
const managementUrl = (
  baseUrl: string,
  path: string,
  query: Auth0ManagementRequestOptions['query'] = {},
): string => {
  const root = new URL(`${baseUrl}/api/v2`)
  const url =
    typeof path === 'string' && path.startsWith('/') ? new URL(`${root.href}${path}`) : undefined
  // Anything the URL parser moved out of the path (a query string, a fragment)
  // or rewrote (dot segments, backslashes, unencoded characters) fails here.
  if (!url || url.origin !== root.origin || url.pathname !== `${root.pathname}${path}`) {
    throw new TypeError(
      "Auth0 Management API path must be a plain path below /api/v2 such as '/users': " +
        'pass query parameters in `query` and wrap dynamic parts in encodeURIComponent().',
    )
  }
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined) url.searchParams.set(name, String(value))
  }
  return url.href
}

/**
 * Sends one authorized Management API request.
 * @param url - The absolute URL.
 * @param accessToken - The Management API bearer token.
 * @param options - Method and JSON body.
 * @returns The parsed JSON response, or `undefined` for an empty body.
 * @throws {Auth0ApiError} When Auth0 answers with a non-2xx status.
 */
const send = async (
  url: string,
  accessToken: string,
  options: Auth0ManagementRequestOptions,
): Promise<unknown> => {
  const json = options.body === undefined ? undefined : JSON.stringify(options.body)
  try {
    const { body } = await sendRequest(url, {
      method: options.method ?? 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`,
        ...(json === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(json === undefined ? {} : { body: json }),
    })
    return body
  } catch (error) {
    // Auth0 no longer accepts the cached token: the next call exchanges a new one.
    if (error instanceof Auth0ApiError && error.status === 401) state.managementToken.value = null
    throw error
  }
}

/**
 * Percent-encodes a user id for use as one path segment.
 * @param userId - The Auth0 user id.
 * @returns The path segment, or `undefined` for an id no user can have.
 */
const toUserSegment = (userId: string): string | undefined => {
  const id = typeof userId === 'string' ? userId.trim() : ''
  // An empty id would address the user LIST, and a dot segment its parent.
  if (!id || id === '.' || id === '..') return undefined
  try {
    return encodeURIComponent(id)
  } catch (_error) {
    // Intentional: encodeURIComponent throws on a lone surrogate, which no
    // Auth0 user id contains — such an id names no user.
    return undefined
  }
}

/**
 * Normalizes a Management API user object.
 * @param body - The parsed response body.
 * @returns The user, or `undefined` when the body is not a user object.
 */
const toUser = (body: unknown): Auth0ManagementUser | undefined => {
  const userId = isRecord(body) ? asString(body.user_id) : undefined
  if (!isRecord(body) || !userId) return undefined
  return {
    userId,
    email: asString(body.email),
    emailVerified: typeof body.email_verified === 'boolean' ? body.email_verified : undefined,
    name: asString(body.name),
    picture: asString(body.picture),
    blocked: typeof body.blocked === 'boolean' ? body.blocked : undefined,
    raw: body,
  }
}

/**
 * The shared client. Configuration is read INSIDE each method — never at
 * import time — so credentials resolved into `process.env` after this module
 * is imported are the ones used on the next call.
 */
const client: Auth0ManagementClient = {
  async getAccessToken() {
    return getAccessToken(resolveContext())
  },

  async request(path, options = {}) {
    const context = resolveContext()
    const url = managementUrl(context.baseUrl, path, options.query)
    const accessToken = await getAccessToken(context)
    return reportFailure('managementRequest', () => send(url, accessToken, options))
  },

  async getUser(userId) {
    const context = resolveContext()
    const segment = toUserSegment(userId)
    if (segment === undefined) return null
    const url = managementUrl(context.baseUrl, `/users/${segment}`)
    const accessToken = await getAccessToken(context)
    return reportFailure('getUser', async () => {
      let body: unknown
      try {
        body = await send(url, accessToken, {})
      } catch (error) {
        // A user that does not exist is an answer, not a vendor failure.
        if (error instanceof Auth0ApiError && error.status === 404) return null
        throw error
      }
      const user = toUser(body)
      if (!user) {
        throw new Auth0ApiError({
          status: 200,
          code: 'invalid_response',
          message: 'the user response has no user_id',
        })
      }
      return user
    })
  },
}

/**
 * Whether the Management API is usable: a domain plus the Machine to Machine
 * credentials (explicitly configured, or `AUTH0_CLIENT_ID` and
 * `AUTH0_CLIENT_SECRET`). ALWAYS check this before calling
 * `getManagementClient()` — the credentials are optional and are not
 * provisioned by default, so admin paths must degrade gracefully or ask the
 * user to connect them.
 *
 * @returns `true` when every Management API setting is present.
 */
export const hasManagementApi = (): boolean => {
  const { domain, clientId, clientSecret } = resolveSettings()
  return Boolean(domain && clientId && clientSecret)
}

/**
 * Returns the Auth0 Management API client. Nothing is configured up front:
 * each method reads the settings when it is called and throws a tagged
 * "not configured" error (clean 503) naming the missing variable, so guard
 * admin paths with `hasManagementApi()`.
 *
 * @returns The Management API client.
 */
export const getManagementClient = (): Auth0ManagementClient => client

/**
 * Test hook: clears the cached signing keys and Management API token AND any
 * settings set via `configureAuth0()`, returning the module to its pristine
 * state. The next call re-reads the environment from scratch.
 */
export const resetAuth0 = (): void => {
  state.settings = {}
  clearCaches()
}
