/**
 * A software authenticator for tests: real ES256 / RS256 / Ed25519 key pairs
 * from `node:crypto`, genuine CBOR attestation objects and authenticator
 * data, and real signatures — the bytes a browser would post.
 *
 * @module
 */

import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto'

import type { AuthenticationResponseJson, RegistrationResponseJson } from '@molecule/api-passkeys'

/** The algorithms the fake authenticator can create keys for. */
export type TestAlgorithm = -7 | -257 | -8

/** A value the test CBOR encoder can write. */
export type Encodable =
  number | string | boolean | null | Uint8Array | Encodable[] | Map<number | string, Encodable>

/** The relying-party id tests run under. */
export const RP_ID = 'example.com'

/** The origin tests run on. */
export const ORIGIN = 'https://app.example.com'

/** Authenticator data flag bits. */
export const FLAGS = { UP: 0x01, UV: 0x04, BE: 0x08, BS: 0x10, AT: 0x40, ED: 0x80 } as const

const head = (major: number, length: number): Buffer => {
  if (length < 24) return Buffer.from([(major << 5) | length])
  if (length < 0x100) return Buffer.from([(major << 5) | 24, length])
  if (length < 0x10000) {
    const bytes = Buffer.alloc(3)
    bytes[0] = (major << 5) | 25
    bytes.writeUInt16BE(length, 1)
    return bytes
  }
  const bytes = Buffer.alloc(5)
  bytes[0] = (major << 5) | 26
  bytes.writeUInt32BE(length, 1)
  return bytes
}

/**
 * Encodes a value as CBOR (definite lengths, insertion-ordered maps).
 *
 * @param value - The value.
 * @returns The CBOR bytes.
 */
export const encodeCbor = (value: Encodable): Buffer => {
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value)
  if (typeof value === 'string') {
    const text = Buffer.from(value, 'utf8')
    return Buffer.concat([head(3, text.length), text])
  }
  if (typeof value === 'boolean') return Buffer.from([value ? 0xf5 : 0xf4])
  if (value === null) return Buffer.from([0xf6])
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), value])
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(encodeCbor)])
  return Buffer.concat([
    head(5, value.size),
    ...[...value].flatMap(([key, item]) => [encodeCbor(key), encodeCbor(item)]),
  ])
}

/**
 * A passkey held by the fake authenticator.
 */
export interface TestPasskey {
  algorithm: TestAlgorithm
  privateKey: KeyObject
  publicKey: KeyObject
  credentialId: Buffer
  coseKey: Map<number | string, Encodable>
}

const jwkBytes = (value: string | undefined): Buffer => Buffer.from(value ?? '', 'base64url')

/**
 * Creates a passkey with a fresh key pair.
 *
 * @param algorithm - The COSE algorithm.
 * @param rsaModulusLength - RSA modulus size in bits (RS256 only).
 * @returns The passkey.
 */
export const createPasskey = (algorithm: TestAlgorithm, rsaModulusLength = 2048): TestPasskey => {
  const credentialId = randomBytes(32)
  if (algorithm === -7) {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const jwk = publicKey.export({ format: 'jwk' })
    const coseKey = new Map<number | string, Encodable>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, jwkBytes(jwk.x)],
      [-3, jwkBytes(jwk.y)],
    ])
    return { algorithm, privateKey, publicKey, credentialId, coseKey }
  }
  if (algorithm === -257) {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: rsaModulusLength,
    })
    const jwk = publicKey.export({ format: 'jwk' })
    const coseKey = new Map<number | string, Encodable>([
      [1, 3],
      [3, -257],
      [-1, jwkBytes(jwk.n)],
      [-2, jwkBytes(jwk.e)],
    ])
    return { algorithm, privateKey, publicKey, credentialId, coseKey }
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const jwk = publicKey.export({ format: 'jwk' })
  const coseKey = new Map<number | string, Encodable>([
    [1, 1],
    [3, -8],
    [-1, 6],
    [-2, jwkBytes(jwk.x)],
  ])
  return { algorithm, privateKey, publicKey, credentialId, coseKey }
}

/**
 * Signs data the way an authenticator does for the given algorithm.
 *
 * @param algorithm - The COSE algorithm.
 * @param privateKey - The private key.
 * @param data - The bytes to sign.
 * @returns The signature (DER for ES256).
 */
export const signWith = (algorithm: TestAlgorithm, privateKey: KeyObject, data: Buffer): Buffer => {
  if (algorithm === -7) return sign('sha256', data, { key: privateKey, dsaEncoding: 'der' })
  if (algorithm === -257) return sign('sha256', data, privateKey)
  return sign(null, data, privateKey)
}

/**
 * SHA-256 of some bytes.
 *
 * @param data - The bytes.
 * @returns The digest.
 */
export const sha256 = (data: Buffer | string): Buffer => createHash('sha256').update(data).digest()

/**
 * Options for building authenticator data.
 */
export interface AuthDataOptions {
  rpId?: string
  flags: number
  signCount: number
  credentialId?: Uint8Array
  coseKey?: Uint8Array
  extensions?: Uint8Array
  trailing?: Uint8Array
}

/**
 * Builds raw authenticator data.
 *
 * @param options - The fields.
 * @returns The authenticator data bytes.
 */
export const buildAuthData = (options: AuthDataOptions): Buffer => {
  const parts: Buffer[] = [sha256(options.rpId ?? RP_ID), Buffer.from([options.flags])]
  const counter = Buffer.alloc(4)
  counter.writeUInt32BE(options.signCount, 0)
  parts.push(counter)
  if (options.credentialId && options.coseKey) {
    const idLength = Buffer.alloc(2)
    idLength.writeUInt16BE(options.credentialId.length, 0)
    parts.push(
      Buffer.alloc(16),
      idLength,
      Buffer.from(options.credentialId),
      Buffer.from(options.coseKey),
    )
  }
  if (options.extensions) parts.push(Buffer.from(options.extensions))
  if (options.trailing) parts.push(Buffer.from(options.trailing))
  return Buffer.concat(parts)
}

/**
 * Overrides for a registration response.
 */
export interface RegistrationOverrides {
  rpId?: string
  origin?: string
  type?: string
  flags?: number
  signCount?: number
  /** Replace the parsed client data entirely. */
  clientData?: Record<string, unknown>
  /** Extra client data fields. */
  clientDataExtra?: Record<string, unknown>
  /** The credential id inside the authenticator data (defaults to the passkey's). */
  authDataCredentialId?: Uint8Array
  /** Raw COSE key bytes (defaults to the passkey's). */
  coseKeyBytes?: Uint8Array
  /** `'none'` (default) or `'packed'` (self attestation), or any other format name. */
  fmt?: string
  /** Builds the attestation statement from the bytes it signs. */
  attStmt?: (authData: Buffer, clientDataHash: Buffer) => Map<number | string, Encodable>
  /** Raw attestationObject bytes (skips building one). */
  attestationObject?: Buffer
}

/**
 * Builds a registration response exactly as `credential.toJSON()` would.
 *
 * @param passkey - The new passkey.
 * @param challenge - The challenge from the registration options.
 * @param overrides - Fields to change.
 * @returns The response JSON.
 */
export const registrationResponse = (
  passkey: TestPasskey,
  challenge: string,
  overrides: RegistrationOverrides = {},
): RegistrationResponseJson => {
  const clientData = Buffer.from(
    JSON.stringify(
      overrides.clientData ?? {
        type: overrides.type ?? 'webauthn.create',
        challenge,
        origin: overrides.origin ?? ORIGIN,
        crossOrigin: false,
        ...overrides.clientDataExtra,
      },
    ),
  )
  const authData = buildAuthData({
    rpId: overrides.rpId,
    flags: overrides.flags ?? FLAGS.UP | FLAGS.UV | FLAGS.AT,
    signCount: overrides.signCount ?? 0,
    credentialId: overrides.authDataCredentialId ?? passkey.credentialId,
    coseKey: overrides.coseKeyBytes ?? encodeCbor(passkey.coseKey),
  })
  const fmt = overrides.fmt ?? 'none'
  const defaultStatement = (signed: Buffer, hash: Buffer): Map<number | string, Encodable> =>
    fmt === 'packed'
      ? new Map<number | string, Encodable>([
          ['alg', passkey.algorithm],
          ['sig', signWith(passkey.algorithm, passkey.privateKey, Buffer.concat([signed, hash]))],
        ])
      : new Map()
  const attStmt = (overrides.attStmt ?? defaultStatement)(authData, sha256(clientData))
  const attestationObject =
    overrides.attestationObject ??
    encodeCbor(
      new Map<number | string, Encodable>([
        ['fmt', fmt],
        ['attStmt', attStmt],
        ['authData', authData],
      ]),
    )
  const id = passkey.credentialId.toString('base64url')
  return {
    id,
    rawId: id,
    type: 'public-key',
    response: {
      clientDataJSON: clientData.toString('base64url'),
      attestationObject: attestationObject.toString('base64url'),
      transports: ['internal', 'hybrid'],
    },
    authenticatorAttachment: 'platform',
    clientExtensionResults: {},
  }
}

/**
 * Overrides for a sign-in response.
 */
export interface AuthenticationOverrides {
  rpId?: string
  origin?: string
  type?: string
  flags?: number
  signCount?: number
  clientDataExtra?: Record<string, unknown>
  /** Sign with this key instead of the passkey's. */
  signer?: TestPasskey
  /** Change the authenticator data after signing. */
  tamperAuthData?: (authData: Buffer) => Buffer
  /** Change the signature after signing. */
  tamperSignature?: (signature: Buffer) => Buffer
}

/**
 * Builds a sign-in response exactly as `credential.toJSON()` would, signed
 * over `authenticatorData ‖ SHA-256(clientDataJSON)`.
 *
 * @param passkey - The passkey signing in.
 * @param challenge - The challenge from the sign-in options.
 * @param overrides - Fields to change.
 * @returns The response JSON.
 */
export const authenticationResponse = (
  passkey: TestPasskey,
  challenge: string,
  overrides: AuthenticationOverrides = {},
): AuthenticationResponseJson => {
  const clientData = Buffer.from(
    JSON.stringify({
      type: overrides.type ?? 'webauthn.get',
      challenge,
      origin: overrides.origin ?? ORIGIN,
      crossOrigin: false,
      ...overrides.clientDataExtra,
    }),
  )
  const authData = buildAuthData({
    rpId: overrides.rpId,
    flags: overrides.flags ?? FLAGS.UP | FLAGS.UV,
    signCount: overrides.signCount ?? 1,
  })
  const signer = overrides.signer ?? passkey
  const signature = signWith(
    signer.algorithm,
    signer.privateKey,
    Buffer.concat([authData, sha256(clientData)]),
  )
  const finalAuthData = overrides.tamperAuthData ? overrides.tamperAuthData(authData) : authData
  const finalSignature = overrides.tamperSignature
    ? overrides.tamperSignature(signature)
    : signature
  const id = passkey.credentialId.toString('base64url')
  return {
    id,
    rawId: id,
    type: 'public-key',
    response: {
      clientDataJSON: clientData.toString('base64url'),
      authenticatorData: finalAuthData.toString('base64url'),
      signature: finalSignature.toString('base64url'),
      userHandle: Buffer.from('user-1', 'utf8').toString('base64url'),
    },
    authenticatorAttachment: 'platform',
    clientExtensionResults: {},
  }
}

const derLength = (length: number): Buffer => {
  if (length < 0x80) return Buffer.from([length])
  if (length < 0x100) return Buffer.from([0x81, length])
  return Buffer.from([0x82, length >> 8, length & 0xff])
}

const der = (tag: number, ...contents: Buffer[]): Buffer => {
  const body = Buffer.concat(contents)
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body])
}

const derOid = (dotted: string): Buffer => {
  const [first, second, ...rest] = dotted.split('.').map(Number)
  const bytes = [first * 40 + second]
  for (const part of rest) {
    const chunk = [part & 0x7f]
    for (let value = part >> 7; value > 0; value >>= 7) chunk.unshift((value & 0x7f) | 0x80)
    bytes.push(...chunk)
  }
  return der(0x06, Buffer.from(bytes))
}

const derUtf8 = (text: string): Buffer => der(0x0c, Buffer.from(text, 'utf8'))

/**
 * Options for a test attestation certificate.
 */
export interface AttestationCertificateOptions {
  /** The subject OU (WebAuthn requires `Authenticator Attestation`). */
  organizationalUnit?: string
  /** Mark the certificate as a CA (forbidden for attestation certificates). */
  ca?: boolean
}

/**
 * Builds a real self-signed X.509 v3 attestation certificate (ES256) for a
 * key pair, with a minimal DER encoder.
 *
 * @param attestationKey - The attestation key pair (ES256).
 * @param options - Certificate fields to change.
 * @returns The DER certificate.
 */
export const createAttestationCertificate = (
  attestationKey: TestPasskey,
  options: AttestationCertificateOptions = {},
): Buffer => {
  const attribute = (oid: string, value: string): Buffer =>
    der(0x31, der(0x30, derOid(oid), derUtf8(value)))
  const name = der(
    0x30,
    attribute('2.5.4.6', 'US'),
    attribute('2.5.4.10', 'Test Vendor'),
    attribute('2.5.4.11', options.organizationalUnit ?? 'Authenticator Attestation'),
    attribute('2.5.4.3', 'Test Attestation'),
  )
  const signatureAlgorithm = der(0x30, derOid('1.2.840.10045.4.3.2'))
  const basicConstraints = der(
    0x30,
    derOid('2.5.29.19'),
    der(0x01, Buffer.from([0xff])),
    der(0x04, options.ca ? der(0x30, der(0x01, Buffer.from([0xff]))) : der(0x30)),
  )
  const tbs = der(
    0x30,
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([0x01, 0x23])),
    signatureAlgorithm,
    name,
    der(0x30, der(0x17, Buffer.from('250101000000Z')), der(0x17, Buffer.from('350101000000Z'))),
    name,
    attestationKey.publicKey.export({ format: 'der', type: 'spki' }),
    der(0xa3, der(0x30, basicConstraints)),
  )
  const signature = signWith(-7, attestationKey.privateKey, tbs)
  return der(0x30, tbs, signatureAlgorithm, der(0x03, Buffer.from([0]), signature))
}
