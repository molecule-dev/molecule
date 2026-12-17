/**
 * Shared fixtures for the Firebase Auth bond's tests: RSA key pairs generated
 * in memory, ID tokens signed with them, and the responses Google's key
 * endpoints and Identity Toolkit give. Nothing here touches the network and no
 * key material is stored in the repository.
 */
import { createHmac, generateKeyPairSync, type KeyObject, sign } from 'node:crypto'

/** The Firebase project the tests verify tokens for. */
export const PROJECT_ID = 'demo-project-1234'

/** The default key endpoint, as a literal: a test must not derive it from the code under test. */
export const JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'

/** The default Identity Toolkit lookup endpoint, as a literal. */
export const LOOKUP_URL = 'https://identitytoolkit.googleapis.com/v1/accounts:lookup'

/** A fixed "now" for every test (2027-01-15T08:00:00Z), in milliseconds. */
export const NOW_MS = 1_800_000_000_000

/** The same instant in seconds, as JWT claims count time. */
export const NOW_SECONDS = NOW_MS / 1000

/** One signing key as Google would publish it. */
export interface TestKey {
  kid: string
  publicKey: KeyObject
  privateKey: KeyObject
}

/**
 * Generates an RSA signing key pair under a key id.
 *
 * @param kid - The key id.
 * @returns The key pair.
 */
export const makeKey = (kid: string): TestKey => ({
  kid,
  ...generateKeyPairSync('rsa', { modulusLength: 2048 }),
})

/**
 * Encodes a value as an unpadded base64url JSON segment.
 *
 * @param value - The JSON value.
 * @returns The base64url text.
 */
export const encodeSegment = (value: unknown): string =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')

/**
 * The claims of a valid ID token for {@link PROJECT_ID}, issued a minute
 * before {@link NOW_SECONDS}.
 *
 * @param overrides - Claims to replace or add; `undefined` removes a claim.
 * @returns The claims.
 */
export const makeClaims = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
  const claims: Record<string, unknown> = {
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    aud: PROJECT_ID,
    sub: 'firebase-uid-123',
    user_id: 'firebase-uid-123',
    iat: NOW_SECONDS - 60,
    auth_time: NOW_SECONDS - 120,
    exp: NOW_SECONDS + 3540,
    email: 'user@example.com',
    email_verified: true,
    ...overrides,
  }
  for (const [name, value] of Object.entries(claims)) {
    if (value === undefined) delete claims[name]
  }
  return claims
}

/**
 * Signs a compact RS256 JWT.
 *
 * @param key - The key that signs it; its `kid` goes in the header.
 * @param claims - The payload.
 * @param header - Header fields to replace or add.
 * @returns The token.
 */
export const signToken = (
  key: TestKey,
  claims: Record<string, unknown> = makeClaims(),
  header: Record<string, unknown> = {},
): string => {
  const signed = `${encodeSegment({ alg: 'RS256', kid: key.kid, typ: 'JWT', ...header })}.${encodeSegment(claims)}`
  const signature = sign('RSA-SHA256', Buffer.from(signed, 'utf8'), key.privateKey)
  return `${signed}.${signature.toString('base64url')}`
}

/**
 * Builds an HS256 token "signed" with a public key's PEM as the HMAC secret —
 * the classic algorithm-confusion forgery.
 *
 * @param key - The key whose public half is misused as the secret.
 * @returns The forged token.
 */
export const forgeHs256Token = (key: TestKey): string => {
  const signed = `${encodeSegment({ alg: 'HS256', kid: key.kid, typ: 'JWT' })}.${encodeSegment(makeClaims())}`
  const secret = key.publicKey.export({ type: 'spki', format: 'pem' })
  return `${signed}.${createHmac('sha256', secret).update(signed).digest('base64url')}`
}

/**
 * A key as one entry of Google's JWK Set.
 *
 * @param key - The key.
 * @returns The JWK with the fields Google publishes.
 */
export const toJwk = (key: TestKey): Record<string, unknown> => ({
  ...key.publicKey.export({ format: 'jwk' }),
  kid: key.kid,
  alg: 'RS256',
  use: 'sig',
})

/**
 * Builds a JSON response.
 *
 * @param status - HTTP status.
 * @param body - JSON body.
 * @param headers - Extra response headers.
 * @returns The response.
 */
export const jsonResponse = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=UTF-8', ...headers },
  })

/**
 * The key endpoint's answer: a JWK Set with Google's `Cache-Control` header.
 *
 * @param keys - The keys to publish.
 * @param cacheControl - The `Cache-Control` value, or `null` to send none.
 * @returns The response.
 */
export const jwksResponse = (
  keys: TestKey[],
  cacheControl: string | null = 'public, max-age=21600, must-revalidate, no-transform',
): Response =>
  jsonResponse(
    200,
    { keys: keys.map(toJwk) },
    cacheControl ? { 'Cache-Control': cacheControl } : {},
  )

/**
 * Identity Toolkit's answer for a found account.
 *
 * @param user - Fields to replace or add on the account.
 * @returns The response.
 */
export const lookupResponse = (user: Record<string, unknown> = {}): Response =>
  jsonResponse(200, {
    kind: 'identitytoolkit#GetAccountInfoResponse',
    users: [
      {
        localId: 'firebase-uid-123',
        email: 'current@example.com',
        emailVerified: true,
        validSince: String(NOW_SECONDS - 86_400),
        disabled: false,
        ...user,
      },
    ],
  })

/**
 * Google's error envelope, as Identity Toolkit and the key endpoint send it.
 *
 * @param status - HTTP status.
 * @param message - The `error.message` (Identity Toolkit's code lives here).
 * @param extra - More `error` fields (`status`, `details`).
 * @returns The response.
 */
export const googleError = (
  status: number,
  message: string,
  extra: Record<string, unknown> = {},
): Response => jsonResponse(status, { error: { code: status, message, ...extra } })

/**
 * Wraps content in a DER tag-length-value.
 *
 * @param tag - The ASN.1 tag byte.
 * @param content - The value bytes.
 * @returns The encoded element.
 */
const der = (tag: number, content: Buffer): Buffer => {
  const { length } = content
  const header =
    length < 0x80
      ? Buffer.from([tag, length])
      : length < 0x100
        ? Buffer.from([tag, 0x81, length])
        : Buffer.from([tag, 0x82, length >> 8, length & 0xff])
  return Buffer.concat([header, content])
}

/**
 * Builds a self-signed X.509 certificate for a key, PEM-encoded — the format
 * of Google's certificate endpoint. `node:crypto` can read certificates but
 * not create them, so the few DER fields a certificate needs are written here.
 *
 * @param key - The key the certificate carries and is signed with.
 * @returns The PEM certificate.
 */
export const toCertificatePem = (key: TestKey): string => {
  const sequence = (...items: Buffer[]): Buffer => der(0x30, Buffer.concat(items))
  // sha256WithRSAEncryption (1.2.840.113549.1.1.11) with NULL parameters.
  const algorithm = sequence(Buffer.from('06092a864886f70d01010b0500', 'hex'))
  // One RDN: commonName (2.5.4.3) = "securetoken-test".
  const name = sequence(
    der(
      0x31,
      sequence(Buffer.from('0603550403', 'hex'), der(0x0c, Buffer.from('securetoken-test'))),
    ),
  )
  const validity = sequence(
    der(0x17, Buffer.from('200101000000Z')),
    der(0x17, Buffer.from('491231235959Z')),
  )
  const tbsCertificate = sequence(
    der(0xa0, der(0x02, Buffer.from([0x02]))), // version 3
    der(0x02, Buffer.from([0x01])), // serial number 1
    algorithm,
    name,
    validity,
    name,
    key.publicKey.export({ type: 'spki', format: 'der' }),
  )
  const signature = sign('RSA-SHA256', tbsCertificate, key.privateKey)
  const certificate = sequence(
    tbsCertificate,
    algorithm,
    der(0x03, Buffer.concat([Buffer.from([0x00]), signature])),
  )
  const lines = certificate.toString('base64').match(/.{1,64}/g) ?? []
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`
}
