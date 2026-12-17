/**
 * WorkOS SSO provider implementation.
 *
 * @module
 */

import type {
  SsoAuthorizationUrlParams,
  SsoConnection,
  SsoExchangeResult,
  SsoProvider,
} from '@molecule/api-sso'

import {
  invalidResponse,
  isRecord,
  requireApiKey,
  requireClientId,
  resolveBaseUrl,
  stringOf,
  workosRequest,
} from './client.js'
import { toSsoConnection, toSsoExchangeResult } from './normalize.js'

/** The most connections WorkOS returns per `GET /connections` page. */
export const WORKOS_MAX_PAGE_SIZE = 100

/**
 * WorkOS token-endpoint error codes caused by the end user's callback (an
 * expired, reused or foreign authorization code), not by a fault: thrown,
 * but not reported to bond telemetry.
 */
const USER_CAUSED_TOKEN_ERRORS = ['invalid_grant'] as const

/**
 * Trims a string and treats blank as absent.
 * @param value - The value to read.
 * @returns The trimmed string, or `undefined` when absent or blank.
 */
const present = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

/**
 * Builds the WorkOS URL that starts an SSO sign-in
 * (`GET <base>/sso/authorize`). Synchronous: no network call.
 *
 * Sends `client_id` (from `WORKOS_CLIENT_ID`), `redirect_uri`,
 * `response_type=code` and `state`, plus `organization`, `connection`,
 * `domain` and `login_hint` for each one set. When several routing selectors
 * are set, all are sent and WorkOS decides which wins — pass only the one you
 * mean.
 *
 * @param params - The callback URL, the CSRF `state`, and at least one
 *   routing selector.
 * @returns The absolute authorization URL to redirect the browser to.
 * @throws {Error} A tagged config-missing error (503) when `WORKOS_CLIENT_ID`
 *   is not set.
 * @throws {TypeError} When `state` is empty, `redirectUri` is not an absolute
 *   http(s) URL, or none of `organizationId`, `connectionId`, `domain` is set.
 */
export const getAuthorizationUrl = (params: SsoAuthorizationUrlParams): string => {
  const clientId = requireClientId()

  // Sent verbatim (never trimmed): the callback must echo exactly the value
  // the app stored, or its `state` comparison fails.
  const state = params.state
  if (!present(state)) {
    throw new TypeError(
      'WorkOS getAuthorizationUrl() needs a non-empty `state`: generate one per sign-in, ' +
        'store it in the session, and compare it with the `state` query parameter of the callback.',
    )
  }

  const redirectUri = present(params.redirectUri)
  let redirectProtocol: string | undefined
  try {
    redirectProtocol = redirectUri ? new URL(redirectUri).protocol : undefined
  } catch (_error) {
    // Intentional: a relative or malformed URI is reported just below.
    redirectProtocol = undefined
  }
  if (!redirectUri || (redirectProtocol !== 'https:' && redirectProtocol !== 'http:')) {
    throw new TypeError(
      'WorkOS getAuthorizationUrl() needs `redirectUri` as an absolute http(s) URL of your ' +
        "callback route (e.g. 'https://app.example.com/auth/sso/callback'), listed under " +
        `Redirects in the WorkOS dashboard; got ${JSON.stringify(params.redirectUri)}.`,
    )
  }

  const organization = present(params.organizationId)
  const connection = present(params.connectionId)
  const domain = present(params.domain)
  if (!organization && !connection && !domain) {
    throw new TypeError(
      'WorkOS getAuthorizationUrl() needs a routing selector: pass `organizationId` (the ' +
        "customer's WorkOS org_... ID, preferred), `connectionId` (conn_...) or `domain`.",
    )
  }

  const url = new URL(`${resolveBaseUrl()}/sso/authorize`)
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('state', state)
  if (organization) url.searchParams.set('organization', organization)
  if (connection) url.searchParams.set('connection', connection)
  if (domain) url.searchParams.set('domain', domain)
  const loginHint = present(params.loginHint)
  if (loginHint) url.searchParams.set('login_hint', loginHint)
  return url.toString()
}

/**
 * Exchanges the SSO callback's `code` for the user's profile
 * (`POST <base>/sso/token`, form-encoded `client_id`, `client_secret` =
 * `WORKOS_API_KEY`, `grant_type=authorization_code`, `code`).
 *
 * `redirectUri` is accepted for interface compatibility and ignored: WorkOS's
 * token endpoint does not take it.
 *
 * @param params - The callback's `code`.
 * @param params.code - The `code` query parameter of the SSO callback.
 * @param params.redirectUri - Ignored by WorkOS.
 * @returns The normalized profile and WorkOS's access token.
 * @throws {TypeError} When `code` is empty.
 * @throws {Error} A tagged config-missing error (503) when `WORKOS_CLIENT_ID`
 *   or `WORKOS_API_KEY` is not set.
 * @throws {WorkOSApiError} When WorkOS rejects the code (`code: 'invalid_grant'`
 *   — expired, reused or foreign; restart the sign-in), rejects the
 *   credentials (`'invalid_client'`), cannot be reached, or returns a body
 *   without a readable profile.
 */
export const exchangeCode = async (params: {
  code: string
  redirectUri?: string
}): Promise<SsoExchangeResult> => {
  const code = present(params.code)
  if (!code) {
    throw new TypeError(
      'WorkOS exchangeCode() needs the `code` query parameter of the SSO callback. When the ' +
        'callback has `error` instead, the sign-in was cancelled or refused — send the user ' +
        'back to the sign-in page.',
    )
  }
  const clientId = requireClientId()
  const apiKey = requireApiKey()

  const { status, body } = await workosRequest({
    operation: 'exchangeCode',
    method: 'POST',
    path: '/sso/token',
    form: new URLSearchParams({
      client_id: clientId,
      client_secret: apiKey,
      grant_type: 'authorization_code',
      code,
    }),
    expectedErrorCodes: USER_CAUSED_TOKEN_ERRORS,
  })

  const result = toSsoExchangeResult(body)
  if (!result) throw invalidResponse('exchangeCode', status, body)
  return result
}

/**
 * Lists WorkOS SSO connections (`GET <base>/connections`), following WorkOS's
 * `after` cursor across pages of up to {@link WORKOS_MAX_PAGE_SIZE}.
 *
 * @param params - Optional filters and limit.
 * @param params.organizationId - Only connections of this organization (`organization_id`).
 * @param params.domain - Only connections routed for this email domain.
 * @param params.limit - The most connections to return (a positive integer).
 *   Omit it to get every matching connection — never only WorkOS's default
 *   first page of 10.
 * @returns The matching connections, newest first (WorkOS's default order).
 * @throws {RangeError} When `limit` is not a positive integer.
 * @throws {Error} A tagged config-missing error (503) when `WORKOS_API_KEY` is not set.
 * @throws {WorkOSApiError} When WorkOS rejects the request, cannot be reached,
 *   or returns an unreadable page.
 */
export const listConnections = async (
  params: { organizationId?: string; domain?: string; limit?: number } = {},
): Promise<SsoConnection[]> => {
  const { limit } = params
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new RangeError(
      `listConnections() limit must be a positive integer (or omitted for all); got ${limit}.`,
    )
  }
  const apiKey = requireApiKey()
  const organizationId = present(params.organizationId)
  const domain = present(params.domain)

  const connections: SsoConnection[] = []
  const seenCursors = new Set<string>()
  let after: string | undefined
  do {
    const pageSize =
      limit === undefined
        ? WORKOS_MAX_PAGE_SIZE
        : Math.min(WORKOS_MAX_PAGE_SIZE, limit - connections.length)
    const query = new URLSearchParams({ limit: String(pageSize) })
    if (organizationId) query.set('organization_id', organizationId)
    if (domain) query.set('domain', domain)
    if (after) query.set('after', after)

    const { status, body } = await workosRequest({
      operation: 'listConnections',
      method: 'GET',
      path: '/connections',
      query,
      apiKey,
    })
    if (!isRecord(body) || !Array.isArray(body.data)) {
      throw invalidResponse('listConnections', status, body)
    }
    for (const raw of body.data) {
      const connection = toSsoConnection(raw)
      if (!connection) throw invalidResponse('listConnections', status, body)
      connections.push(connection)
    }

    const metadata = isRecord(body.list_metadata) ? body.list_metadata : undefined
    const next = metadata ? stringOf(metadata, 'after') : undefined
    // A cursor seen before would loop forever: stop instead of re-reading pages.
    after = next && !seenCursors.has(next) ? next : undefined
    if (after) seenCursors.add(after)
  } while (after && (limit === undefined || connections.length < limit))

  return limit === undefined ? connections : connections.slice(0, limit)
}

/**
 * Fetches one WorkOS SSO connection (`GET <base>/connections/{id}`).
 *
 * @param connectionId - The connection's ID (`conn_…`).
 * @returns The connection, or `null` when WorkOS answers 404.
 * @throws {TypeError} When `connectionId` is empty.
 * @throws {Error} A tagged config-missing error (503) when `WORKOS_API_KEY` is not set.
 * @throws {WorkOSApiError} When WorkOS rejects the request (other than 404),
 *   cannot be reached, or returns an unreadable connection.
 */
export const getConnection = async (connectionId: string): Promise<SsoConnection | null> => {
  const id = present(connectionId)
  if (!id) {
    throw new TypeError('WorkOS getConnection() needs a connection ID (conn_...).')
  }
  const apiKey = requireApiKey()

  const { status, body } = await workosRequest({
    operation: 'getConnection',
    method: 'GET',
    path: `/connections/${encodeURIComponent(id)}`,
    apiKey,
    allowNotFound: true,
  })
  if (status === 404) return null

  const connection = toSsoConnection(body)
  if (!connection) throw invalidResponse('getConnection', status, body)
  return connection
}

/**
 * The WorkOS SSO provider implementing the `@molecule/api-sso` interface.
 */
export const provider: SsoProvider = {
  getAuthorizationUrl,
  exchangeCode,
  listConnections,
  getConnection,
}
