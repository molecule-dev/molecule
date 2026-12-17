/**
 * Shared fixtures for the Auth0 bond's tests: locally generated RSA keys, JWTs
 * signed with them, and helpers around the mocked global `fetch`. Nothing here
 * touches the network.
 */
import { createHmac, createSign, generateKeyPairSync, type KeyObject } from 'node:crypto'

import type { Mock } from 'vitest'

/** The tenant every test configures unless it says otherwise. */
export const DOMAIN = 'tenant.us.auth0.com'
export const ISSUER = `https://${DOMAIN}/`
export const JWKS_URL = `https://${DOMAIN}/.well-known/jwks.json`
export const AUDIENCE = 'https://api.example.com'

export const ENV_KEYS = [
  'AUTH0_DOMAIN',
  'AUTH0_AUDIENCE',
  'AUTH0_CLIENT_ID',
  'AUTH0_CLIENT_SECRET',
  'AUTH0_BASE_URL',
] as const

/** The signature of the global `fetch` the bond calls. */
export type FetchMock = Mock<
  (input: string | URL | Request, init?: RequestInit) => Promise<Response>
>

/** An RSA key pair plus the JWK Auth0 would publish for it. */
export interface TestKey {
  kid: string
  privateKey: KeyObject
  publicKey: KeyObject
  jwk: Record<string, unknown>
}

export const makeKey = (kid: string, modulusLength = 2048): TestKey => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength })
  const { n, e } = publicKey.export({ format: 'jwk' })
  return { kid, privateKey, publicKey, jwk: { kty: 'RSA', use: 'sig', alg: 'RS256', kid, n, e } }
}

export const encodeSegment = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url')

/** The current time in whole seconds (honors a faked `Date`). */
export const nowSeconds = (): number => Math.floor(Date.now() / 1000)

/** Claims of a valid user access token; `undefined` overrides remove a claim. */
export const userClaims = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  iss: ISSUER,
  sub: 'auth0|user-123',
  aud: AUDIENCE,
  iat: nowSeconds(),
  exp: nowSeconds() + 3600,
  azp: 'spa-client-id',
  scope: 'openid profile',
  ...overrides,
})

/** Signs a JWT with RS256; `header` overrides the default `{ alg, typ, kid }`. */
export const signToken = (
  key: TestKey,
  payload: unknown,
  header: Record<string, unknown> = {},
): string => {
  const signingInput = `${encodeSegment({ alg: 'RS256', typ: 'JWT', kid: key.kid, ...header })}.${encodeSegment(payload)}`
  const signature = createSign('RSA-SHA256')
    .update(signingInput)
    .sign(key.privateKey)
    .toString('base64url')
  return `${signingInput}.${signature}`
}

/**
 * The classic algorithm-confusion forgery: an HS256 token whose HMAC secret is
 * the tenant's PUBLIC key, which anyone can download.
 */
export const forgeHs256Token = (key: TestKey, payload: unknown): string => {
  const signingInput = `${encodeSegment({ alg: 'HS256', typ: 'JWT', kid: key.kid })}.${encodeSegment(payload)}`
  const secret = key.publicKey.export({ type: 'spki', format: 'pem' })
  return `${signingInput}.${createHmac('sha256', secret).update(signingInput).digest('base64url')}`
}

export const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

export const jwksResponse = (...keys: TestKey[]): Response =>
  jsonResponse(200, { keys: keys.map((key) => key.jwk) })

/** One call the bond made to the mocked `fetch`, decoded for assertions. */
export interface RecordedRequest {
  url: string
  init: RequestInit
  headers: Headers
  body: unknown
}

export const requestAt = (mockFetch: FetchMock, index: number): RecordedRequest => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call #${index} was not made`)
  const [input, init = {}] = call
  return {
    url: String(input),
    init,
    headers: new Headers(init.headers),
    body: typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : init.body,
  }
}

export const requestedUrls = (mockFetch: FetchMock): string[] =>
  mockFetch.mock.calls.map(([input]) => String(input))
