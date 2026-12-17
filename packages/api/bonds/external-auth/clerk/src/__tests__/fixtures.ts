/**
 * Shared fixtures for the Clerk bond's tests: locally generated RSA keys,
 * session tokens signed with them, publishable keys, and helpers around the
 * mocked global `fetch`. Nothing here touches the network.
 */
import { createHmac, createSign, generateKeyPairSync, type KeyObject } from 'node:crypto'

import type { Mock } from 'vitest'

/** The Frontend API host every test's publishable key names unless it says otherwise. */
export const FAPI_HOST = 'clerk.example.com'
export const ISSUER = `https://${FAPI_HOST}`
export const FAPI_JWKS_URL = `${ISSUER}/.well-known/jwks.json`
export const BACKEND_BASE_URL = 'https://api.clerk.com/v1'
export const BACKEND_JWKS_URL = `${BACKEND_BASE_URL}/jwks`
export const SECRET_KEY = 'sk_test_' + 'secret123'
export const APP_ORIGIN = 'https://app.example.com'
export const USER_ID = 'user_2NNEqL2nrIRdJ194ndJqAHwEfxC'

/** Every environment variable the bond reads. */
export const ENV_KEYS = [
  'CLERK_SECRET_KEY',
  'CLERK_PUBLISHABLE_KEY',
  'VITE_CLERK_PUBLISHABLE_KEY',
  'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY',
  'CLERK_JWKS_URL',
  'CLERK_BASE_URL',
] as const

/**
 * A publishable key the way Clerk builds one: `pk_test_` / `pk_live_` + base64 of `<host>$`.
 * @param host - The Frontend API host.
 * @param environment - The instance type.
 * @returns The publishable key.
 */
export const publishableKeyFor = (host: string, environment: 'test' | 'live' = 'test'): string =>
  `pk_${environment}_${Buffer.from(`${host}$`).toString('base64')}`

export const PUBLISHABLE_KEY = publishableKeyFor(FAPI_HOST)

/** The signature of the global `fetch` the bond calls. */
export type FetchMock = Mock<
  (input: string | URL | Request, init?: RequestInit) => Promise<Response>
>

/** An RSA key pair plus the JWK Clerk would publish for it. */
export interface TestKey {
  kid: string
  privateKey: KeyObject
  publicKey: KeyObject
  jwk: Record<string, unknown>
}

/**
 * Generates a real RSA key pair and the JWK Clerk would publish for it.
 * @param kid - The key id.
 * @param modulusLength - The key size in bits.
 * @returns The key.
 */
export const makeKey = (kid: string, modulusLength = 2048): TestKey => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength })
  const { n, e } = publicKey.export({ format: 'jwk' })
  return { kid, privateKey, publicKey, jwk: { kty: 'RSA', use: 'sig', alg: 'RS256', kid, n, e } }
}

/**
 * The same key pair under another key id (a made-up `kid` costs no key generation).
 * @param key - The key.
 * @param kid - The new key id.
 * @returns The relabelled key.
 */
export const withKid = (key: TestKey, kid: string): TestKey => ({
  ...key,
  kid,
  jwk: { ...key.jwk, kid },
})

export const encodeSegment = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url')

/** The current time in whole seconds (honors a faked `Date`). */
export const nowSeconds = (): number => Math.floor(Date.now() / 1000)

/**
 * Claims of a valid Clerk v2 session token; `undefined` overrides remove a claim.
 * @param overrides - Claims to add, replace or (with `undefined`) remove.
 * @returns The claims.
 */
export const sessionClaims = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
  const claims: Record<string, unknown> = {
    iss: ISSUER,
    sub: USER_ID,
    sid: 'sess_2abc',
    azp: APP_ORIGIN,
    iat: nowSeconds(),
    nbf: nowSeconds() - 5,
    exp: nowSeconds() + 60,
    v: 2,
    sts: 'active',
    ...overrides,
  }
  for (const [name, value] of Object.entries(claims)) {
    if (value === undefined) delete claims[name]
  }
  return claims
}

/**
 * Signs a JWT with RS256; `header` overrides the default `{ alg, typ, kid }`.
 * @param key - The signing key.
 * @param payload - The claims.
 * @param header - Header fields to add or replace (`undefined` keeps the key in the JSON out).
 * @returns The compact JWT.
 */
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
 * The classic algorithm-confusion forgery: an HS256 token whose HMAC secret is the instance's
 * PUBLIC key, which anyone can download.
 * @param key - The key whose public half is used as the HMAC secret.
 * @param payload - The claims.
 * @returns The forged token.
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

/**
 * A Backend API user object, with the wire's own snake_case names.
 * @param overrides - Fields to add or replace.
 * @returns The user object.
 */
export const clerkUserJson = (
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  object: 'user',
  id: USER_ID,
  username: 'ada',
  first_name: 'Ada',
  last_name: 'Lovelace',
  image_url: 'https://img.clerk.com/ada.png',
  external_id: 'ext-1',
  primary_email_address_id: 'idn_primary',
  email_addresses: [
    {
      id: 'idn_secondary',
      email_address: 'ada@old.example.com',
      verification: { status: 'unverified' },
    },
    {
      id: 'idn_primary',
      email_address: 'ada@example.com',
      verification: { status: 'verified' },
    },
  ],
  banned: false,
  locked: false,
  public_metadata: { plan: 'pro' },
  private_metadata: { stripeId: 'cus_1' },
  unsafe_metadata: {},
  created_at: 1_700_000_000_000,
  updated_at: 1_700_000_100_000,
  last_sign_in_at: 1_700_000_200_000,
  ...overrides,
})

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

const originalEnv: Record<string, string | undefined> = {}
for (const key of ENV_KEYS) originalEnv[key] = process.env[key]

/** Removes every Clerk environment variable, so a test starts from an unconfigured process. */
export const clearClerkEnv = (): void => {
  for (const key of ENV_KEYS) delete process.env[key]
}

/** Puts back the Clerk environment variables the process started with. */
export const restoreClerkEnv = (): void => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnv[key]
  }
}
