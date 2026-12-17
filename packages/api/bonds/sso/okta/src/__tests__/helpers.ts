/**
 * Shared fixtures for the Okta SSO bond tests: a real RSA signing key, a JWT
 * signer, Okta-shaped responses and a `fetch` stand-in routed by endpoint.
 *
 * @module
 */

import { createHash, generateKeyPairSync, type KeyObject, sign } from 'node:crypto'

import { expect, vi } from 'vitest'

/** The global `fetch` stand-in every test installs (the bond has no SDK). */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

export const DOMAIN = 'dev-123456.okta.com'
export const CLIENT_ID = '0oa1b2c3d4e5f6g7h8i9'
export const CLIENT_SECRET = 'okta-client-secret_VALUE-1234567890'
export const ISSUER = `https://${DOMAIN}/oauth2/default`
export const AUTHORIZE_URL = `${ISSUER}/v1/authorize`
export const TOKEN_URL = `${ISSUER}/v1/token`
export const KEYS_URL = `${ISSUER}/v1/keys`
export const USERINFO_URL = `${ISSUER}/v1/userinfo`
export const REDIRECT_URI = 'https://app.example.com/auth/sso/callback'
/** The Okta org ID — the `idp` claim of users who sign in with an Okta account. */
export const ORG_ID = '00ok1u7AsAkrwdZL3z0g3'
export const USER_ID = '00uid4BxXw6I6TV4m0g3'
export const ACCESS_TOKEN = 'eyJraWQiOiJhY2Nlc3MifQ.access-token-payload.signature'
export const KID = 'kid-current'

/** The authorization server's signing key pair. */
export const signingKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
/** A key pair Okta does not publish (an attacker's). */
export const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 })

/**
 * Sets the required Okta environment and clears the optional variables.
 */
export const setOktaEnv = (): void => {
  process.env.OKTA_DOMAIN = DOMAIN
  process.env.OKTA_CLIENT_ID = CLIENT_ID
  process.env.OKTA_CLIENT_SECRET = CLIENT_SECRET
  delete process.env.OKTA_AUTH_SERVER_ID
  delete process.env.OKTA_BASE_URL
}

/**
 * The current time in whole seconds.
 * @returns Seconds since the epoch.
 */
export const nowSeconds = (): number => Math.floor(Date.now() / 1000)

/**
 * The public JWK of a key, as Okta's `/keys` lists it.
 * @param key - The public key.
 * @param overrides - Fields to change or add.
 * @returns The JWK.
 */
export const jwkOf = (
  key: KeyObject = signingKey.publicKey,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  ...key.export({ format: 'jwk' }),
  kid: KID,
  use: 'sig',
  alg: 'RS256',
  ...overrides,
})

/**
 * Base64url-encodes a JSON value.
 * @param value - The value.
 * @returns The encoded segment.
 */
export const segment = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url')

/**
 * Signs a compact JWT with RS256 (RSASSA-PKCS1-v1_5 SHA-256).
 * @param payload - The claims.
 * @param options - Header overrides and the private key.
 * @param options.header - Header fields to change or add.
 * @param options.key - The private key (defaults to the published one).
 * @returns The compact JWT.
 */
export const signJwt = (
  payload: Record<string, unknown>,
  options: { header?: Record<string, unknown>; key?: KeyObject } = {},
): string => {
  const header = segment({ alg: 'RS256', kid: KID, typ: 'JWT', ...options.header })
  const body = segment(payload)
  const signature = sign(
    'sha256',
    Buffer.from(`${header}.${body}`),
    options.key ?? signingKey.privateKey,
  ).toString('base64url')
  return `${header}.${body}.${signature}`
}

/**
 * The `at_hash` of an access token, computed independently of the bond.
 * @param accessToken - The access token.
 * @returns The base64url left half of its SHA-256.
 */
export const atHashOf = (accessToken: string): string =>
  createHash('sha256').update(accessToken).digest().subarray(0, 16).toString('base64url')

/**
 * Valid ID-token claims as Okta's `default` authorization server issues them.
 * @param overrides - Claims to change or add (`undefined` removes one).
 * @returns The claims.
 */
export const idTokenClaims = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
  const now = nowSeconds()
  const claims: Record<string, unknown> = {
    ver: 1,
    iss: ISSUER,
    sub: USER_ID,
    aud: CLIENT_ID,
    iat: now - 5,
    exp: now + 3600,
    jti: 'ID.4eAWJOCMB3SX8XewDfVR',
    amr: ['pwd'],
    idp: ORG_ID,
    auth_time: now - 10,
    at_hash: atHashOf(ACCESS_TOKEN),
    email: 'john.doe@example.com',
    ...overrides,
  }
  for (const [key, value] of Object.entries(claims)) {
    if (value === undefined) delete claims[key]
  }
  return claims
}

/**
 * Builds a JSON `Response` the way Okta answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @param headers - Extra headers.
 * @returns The response.
 */
export const jsonResponse = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })

/**
 * Okta's token-endpoint success response.
 * @param overrides - Top-level fields to change or add.
 * @returns The 200 response.
 */
export const tokenResponse = (overrides: Record<string, unknown> = {}): Response =>
  jsonResponse(200, {
    token_type: 'Bearer',
    expires_in: 3600,
    access_token: ACCESS_TOKEN,
    scope: 'openid profile email',
    id_token: signJwt(idTokenClaims()),
    ...overrides,
  })

/**
 * Okta's `/keys` response.
 * @param keys - The JWKs (defaults to the published signing key).
 * @returns The 200 response.
 */
export const keysResponse = (keys: unknown[] = [jwkOf()]): Response => jsonResponse(200, { keys })

/**
 * An Okta `/userinfo` body.
 * @param overrides - Claims to change or add.
 * @returns The body.
 */
export const userInfoBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  sub: USER_ID,
  name: 'John Doe',
  given_name: 'John',
  family_name: 'Doe',
  locale: 'en-US',
  email: ' John.Doe@Example.com ',
  email_verified: true,
  groups: ['Everyone', 'Admins'],
  ...overrides,
})

/** Per-endpoint response factories for {@link installOkta}. */
export interface OktaRoutes {
  token?: () => Response | Promise<Response>
  keys?: () => Response | Promise<Response>
  userinfo?: () => Response | Promise<Response>
}

/**
 * Routes `mockFetch` by endpoint (`…/v1/token`, `…/v1/keys`, `…/v1/userinfo`),
 * with Okta's success responses by default. Any other URL answers 404.
 * @param routes - Responses to replace.
 */
export const installOkta = (routes: OktaRoutes = {}): void => {
  mockFetch.mockImplementation(async (input) => {
    const { pathname } = new URL(String(input))
    if (pathname.endsWith('/v1/token')) return (routes.token ?? (() => tokenResponse()))()
    if (pathname.endsWith('/v1/keys')) return (routes.keys ?? (() => keysResponse()))()
    if (pathname.endsWith('/v1/userinfo')) {
      return (routes.userinfo ?? (() => jsonResponse(200, userInfoBody())))()
    }
    return jsonResponse(404, { errorCode: 'E0000022', errorSummary: 'Not found' })
  })
}

/** One recorded fetch call. */
export interface RecordedRequest {
  url: URL
  init: RequestInit
  headers: Headers
}

/**
 * Reads the n-th request the bond made.
 * @param index - The zero-based call index.
 * @returns The parsed URL, init and headers of that call.
 */
export const requestAt = (index: number): RecordedRequest => {
  const [input, init] = mockFetch.mock.calls[index] ?? []
  if (input === undefined || !init) throw new Error(`fetch call ${index} was not made with init`)
  return { url: new URL(String(input)), init, headers: new Headers(init.headers) }
}

/**
 * Reads every request the bond made to an endpoint.
 * @param suffix - The path suffix, e.g. `'/v1/keys'`.
 * @returns The matching requests, in order.
 */
export const requestsTo = (suffix: string): RecordedRequest[] =>
  mockFetch.mock.calls
    .map((_call, index) => requestAt(index))
    .filter((request) => request.url.pathname.endsWith(suffix))

/**
 * Reads the single request the bond made.
 * @returns The parsed URL, init and headers of the only fetch call.
 */
export const onlyRequest = (): RecordedRequest => {
  expect(mockFetch).toHaveBeenCalledTimes(1)
  return requestAt(0)
}

/**
 * Runs a call that must throw (or reject) and returns what it threw.
 * @param run - The call expected to fail.
 * @returns The thrown value.
 */
export const failureOf = async (run: () => unknown): Promise<unknown> => {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to fail, but it succeeded')
}
