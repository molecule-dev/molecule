/**
 * End-to-end tests for the WebAuthn provider with real ES256, RS256 and
 * Ed25519 key pairs, genuine CBOR attestation objects and real signatures.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { randomBytes } from 'node:crypto'

import { trackBondFailure } from '@molecule/api-analytics'
import type { PasskeyCredentialRecord } from '@molecule/api-passkeys'
import * as core from '@molecule/api-passkeys'

import * as bond from '../index.js'
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  provider,
  verifyAuthentication,
  verifyRegistration,
} from '../provider.js'
import { WEBAUTHN_FAILURE_REASONS } from '../types.js'
import {
  type AttestationCertificateOptions,
  authenticationResponse,
  buildAuthData,
  createAttestationCertificate,
  createPasskey,
  type Encodable,
  encodeCbor,
  FLAGS,
  ORIGIN,
  registrationResponse,
  RP_ID,
  signWith,
  type TestAlgorithm,
  type TestPasskey,
} from './fake-authenticator.js'

const ALGORITHMS: Array<[string, TestAlgorithm]> = [
  ['ES256 (P-256)', -7],
  ['RS256 (RSA)', -257],
  ['EdDSA (Ed25519)', -8],
]

const challenge = (): string => randomBytes(32).toString('base64url')

const register = async (
  passkey: TestPasskey,
  overrides: Parameters<typeof registrationResponse>[2] = {},
  requireUserVerification = false,
): Promise<Awaited<ReturnType<typeof verifyRegistration>>> => {
  const expectedChallenge = challenge()
  return verifyRegistration({
    response: registrationResponse(passkey, expectedChallenge, overrides),
    expectedChallenge,
    expectedOrigin: ORIGIN,
    expectedRpId: RP_ID,
    requireUserVerification,
  })
}

const registeredRecord = async (passkey: TestPasskey): Promise<PasskeyCredentialRecord> => {
  const result = await register(passkey)
  if (!result.verified || !result.credential)
    throw new Error(`registration failed: ${result.reason}`)
  return result.credential
}

const signIn = async (
  passkey: TestPasskey,
  credential: PasskeyCredentialRecord,
  overrides: Parameters<typeof authenticationResponse>[2] = {},
  requireUserVerification = false,
): Promise<Awaited<ReturnType<typeof verifyAuthentication>>> => {
  const expectedChallenge = challenge()
  return verifyAuthentication({
    response: authenticationResponse(passkey, expectedChallenge, overrides),
    credential,
    expectedChallenge,
    expectedOrigin: [ORIGIN, 'http://localhost:3000'],
    expectedRpId: RP_ID,
    requireUserVerification,
  })
}

const passkeys = new Map<TestAlgorithm, TestPasskey>(
  ALGORITHMS.map(([, alg]) => [alg, createPasskey(alg)]),
)
const keyFor = (alg: TestAlgorithm): TestPasskey => {
  const passkey = passkeys.get(alg)
  if (!passkey) throw new Error('missing test passkey')
  return passkey
}

beforeEach(() => {
  vi.mocked(trackBondFailure).mockClear()
})

describe('generateRegistrationOptions', () => {
  it('returns a fresh 32-byte base64url challenge and browser-ready creation options', async () => {
    const { challenge: first, options } = await generateRegistrationOptions({
      rpId: RP_ID,
      rpName: 'Example',
      userId: 'user-1',
      userName: 'ada@example.com',
      excludeCredentialIds: ['AQID'],
    })
    const { challenge: second } = await generateRegistrationOptions({
      rpId: RP_ID,
      rpName: 'Example',
      userId: 'user-1',
      userName: 'ada@example.com',
    })

    expect(Buffer.from(first, 'base64url')).toHaveLength(32)
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(first).not.toBe(second)
    expect(options).toEqual({
      challenge: first,
      rp: { id: RP_ID, name: 'Example' },
      user: {
        id: Buffer.from('user-1').toString('base64url'),
        name: 'ada@example.com',
        displayName: 'ada@example.com',
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -8 },
        { type: 'public-key', alg: -257 },
      ],
      timeout: 60_000,
      attestation: 'none',
      excludeCredentials: [{ type: 'public-key', id: 'AQID' }],
      authenticatorSelection: {
        residentKey: 'preferred',
        requireResidentKey: false,
        userVerification: 'preferred',
      },
      extensions: { credProps: true },
    })
  })

  it('honours display name, user verification, resident key and timeout', async () => {
    const { options } = await generateRegistrationOptions({
      rpId: 'localhost',
      rpName: 'Local',
      userId: 'u',
      userName: 'u@example.com',
      userDisplayName: 'Ada Lovelace',
      userVerification: 'required',
      residentKey: 'required',
      timeoutMs: 120_000,
    })
    expect(options).toMatchObject({
      user: { displayName: 'Ada Lovelace' },
      timeout: 120_000,
      authenticatorSelection: {
        residentKey: 'required',
        requireResidentKey: true,
        userVerification: 'required',
      },
    })
  })

  it.each([
    ['an rpId with a scheme', { rpId: 'https://example.com' }, /rpId/],
    ['an rpId with a port', { rpId: 'example.com:443' }, /rpId/],
    ['an uppercase rpId', { rpId: 'Example.com' }, /rpId/],
    ['an IP address rpId', { rpId: '127.0.0.1' }, /rpId/],
    ['an empty userId', { userId: '' }, /userId/],
    ['a userId over 64 bytes', { userId: 'x'.repeat(65) }, /64 bytes/],
    ['an empty rpName', { rpName: ' ' }, /rpName/],
    ['a bad exclude id', { excludeCredentialIds: ['not base64url!'] }, /excludeCredentialIds/],
    ['a zero timeout', { timeoutMs: 0 }, /timeoutMs/],
    ['an unknown userVerification', { userVerification: 'always' }, /userVerification/],
  ])('throws for %s', async (_label, override, message) => {
    await expect(
      generateRegistrationOptions({
        rpId: RP_ID,
        rpName: 'Example',
        userId: 'user-1',
        userName: 'ada@example.com',
        ...(override as object),
      }),
    ).rejects.toThrow(message)
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        bond: 'passkeys-webauthn',
        operation: 'generateRegistrationOptions',
      }),
    )
  })
})

describe('generateAuthenticationOptions', () => {
  it('omits allowCredentials for username-less sign-in', async () => {
    const { challenge: issued, options } = await generateAuthenticationOptions({ rpId: RP_ID })
    expect(Buffer.from(issued, 'base64url')).toHaveLength(32)
    expect(options).toEqual({
      challenge: issued,
      rpId: RP_ID,
      timeout: 60_000,
      userVerification: 'preferred',
    })
  })

  it('lists allowed credentials when given', async () => {
    const { options } = await generateAuthenticationOptions({
      rpId: RP_ID,
      allowCredentialIds: ['AQID', 'BAUG'],
      userVerification: 'required',
      timeoutMs: 30_000,
    })
    expect(options).toMatchObject({
      userVerification: 'required',
      timeout: 30_000,
      allowCredentials: [
        { type: 'public-key', id: 'AQID' },
        { type: 'public-key', id: 'BAUG' },
      ],
    })
  })

  it('throws for an invalid rpId or credential id', async () => {
    await expect(generateAuthenticationOptions({ rpId: 'example.com/' })).rejects.toThrow(/rpId/)
    await expect(
      generateAuthenticationOptions({ rpId: RP_ID, allowCredentialIds: [''] }),
    ).rejects.toThrow(/allowCredentialIds/)
  })
})

describe.each(ALGORITHMS)('%s round trip', (_label, alg) => {
  it('registers with fmt none and signs in', async () => {
    const passkey = keyFor(alg)
    const result = await register(passkey, {}, true)

    expect(result.verified).toBe(true)
    expect(result.reason).toBeUndefined()
    expect(result.credential).toEqual({
      id: passkey.credentialId.toString('base64url'),
      publicKey: passkey.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
      counter: 0,
      transports: ['internal', 'hybrid'],
      algorithm: alg,
      deviceType: 'singleDevice',
      backedUp: false,
    })

    const credential = result.credential as PasskeyCredentialRecord
    const first = await signIn(passkey, credential, { signCount: 0 }, true)
    expect(first).toEqual({ verified: true, newCounter: 0, userVerified: true })
  })

  it('registers with packed self attestation', async () => {
    const result = await register(keyFor(alg), { fmt: 'packed' })
    expect(result.verified).toBe(true)
    expect(result.credential?.algorithm).toBe(alg)
  })

  it('advances the counter across sign-ins and rejects a replayed counter', async () => {
    const passkey = keyFor(alg)
    const credential = await registeredRecord(passkey)

    const first = await signIn(passkey, credential, { signCount: 5 })
    expect(first).toEqual({ verified: true, newCounter: 5, userVerified: true })

    const stored = { ...credential, counter: 5 }
    expect(await signIn(passkey, stored, { signCount: 5 })).toEqual({
      verified: false,
      reason: 'counter-not-increased',
    })
    expect(await signIn(passkey, stored, { signCount: 4 })).toEqual({
      verified: false,
      reason: 'counter-not-increased',
    })
    expect(await signIn(passkey, stored, { signCount: 6 })).toMatchObject({
      verified: true,
      newCounter: 6,
    })
  })

  it('rejects a tampered signature', async () => {
    const passkey = keyFor(alg)
    const credential = await registeredRecord(passkey)
    const result = await signIn(passkey, credential, {
      tamperSignature: (signature) => {
        const copy = Buffer.from(signature)
        copy[copy.length - 1] ^= 0x01
        return copy
      },
    })
    expect(result).toEqual({ verified: false, reason: 'signature-invalid' })
  })

  it('rejects authenticator data changed after signing', async () => {
    const passkey = keyFor(alg)
    const credential = await registeredRecord(passkey)
    const result = await signIn(passkey, credential, {
      signCount: 1,
      tamperAuthData: (authData) => {
        const copy = Buffer.from(authData)
        copy.writeUInt32BE(1000, 33)
        return copy
      },
    })
    expect(result).toEqual({ verified: false, reason: 'signature-invalid' })
  })

  it('rejects a signature from a different key', async () => {
    const passkey = keyFor(alg)
    const credential = await registeredRecord(passkey)
    const result = await signIn(passkey, credential, { signer: createPasskey(alg) })
    expect(result).toEqual({ verified: false, reason: 'signature-invalid' })
  })
})

describe('verifyRegistration rejections', () => {
  const passkey = keyFor(-7)

  it.each([
    ['a wrong challenge', 'challenge-mismatch'],
    ['a wrong origin', 'origin-mismatch'],
    ['a wrong rpId', 'rp-id-mismatch'],
    ['a webauthn.get client data type', 'type-mismatch'],
    ['a cleared UP flag', 'user-not-present'],
  ])('resolves { verified: false } for %s', async (label, reason) => {
    const expectedChallenge = challenge()
    const response = registrationResponse(
      passkey,
      label === 'a wrong challenge' ? challenge() : expectedChallenge,
      {
        origin: label === 'a wrong origin' ? 'https://evil.example' : undefined,
        rpId: label === 'a wrong rpId' ? 'evil.example' : undefined,
        type: label === 'a webauthn.get client data type' ? 'webauthn.get' : undefined,
        flags: label === 'a cleared UP flag' ? FLAGS.UV | FLAGS.AT : undefined,
      },
    )
    const result = await verifyRegistration({
      response,
      expectedChallenge,
      expectedOrigin: ORIGIN,
      expectedRpId: RP_ID,
    })
    expect(result).toEqual({ verified: false, reason })
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('rejects a registration without attested credential data', async () => {
    const authData = buildAuthData({ flags: FLAGS.UP | FLAGS.UV, signCount: 0 })
    const attestationObject = encodeCbor(
      new Map<number | string, Encodable>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData],
      ]),
    )
    expect(await register(passkey, { attestationObject })).toEqual({
      verified: false,
      reason: 'missing-credential-data',
    })
  })

  it('requires the UV flag only when requireUserVerification is true', async () => {
    const flags = FLAGS.UP | FLAGS.AT
    expect((await register(passkey, { flags })).verified).toBe(true)
    expect(await register(passkey, { flags }, true)).toEqual({
      verified: false,
      reason: 'user-not-verified',
    })
  })

  it('records backup eligibility and state as deviceType / backedUp', async () => {
    const result = await register(passkey, {
      flags: FLAGS.UP | FLAGS.UV | FLAGS.AT | FLAGS.BE | FLAGS.BS,
    })
    expect(result.credential).toMatchObject({ deviceType: 'multiDevice', backedUp: true })
    expect(await register(passkey, { flags: FLAGS.UP | FLAGS.AT | FLAGS.BS })).toEqual({
      verified: false,
      reason: 'malformed-authenticator-data',
    })
  })

  it('rejects malformed CBOR in the attestation object', async () => {
    for (const bytes of [
      Buffer.from([0xa3, 0x63, 0x66]), // truncated map
      Buffer.from([0xbf, 0xff]), // indefinite-length map
      Buffer.from([0xc0, 0x00]), // tag
      Buffer.concat([encodeCbor(new Map()), Buffer.from([0x00])]), // trailing byte
    ]) {
      expect(await register(passkey, { attestationObject: bytes })).toEqual({
        verified: false,
        reason: 'malformed-attestation',
      })
    }
    expect(
      await register(passkey, { attestationObject: encodeCbor(new Map([['fmt', 'none']])) }),
    ).toEqual({ verified: false, reason: 'malformed-attestation' })
  })

  it('rejects truncated or over-long authenticator data', async () => {
    const coseKey = encodeCbor(passkey.coseKey)
    expect(
      await register(passkey, { coseKeyBytes: coseKey.subarray(0, coseKey.length - 3) }),
    ).toEqual({
      verified: false,
      reason: 'malformed-authenticator-data',
    })
    expect(
      await register(passkey, { coseKeyBytes: Buffer.concat([coseKey, Buffer.from([0x00])]) }),
    ).toEqual({ verified: false, reason: 'malformed-authenticator-data' })
  })

  it('rejects a credential id that differs from the authenticator data', async () => {
    expect(await register(passkey, { authDataCredentialId: randomBytes(32) })).toEqual({
      verified: false,
      reason: 'credential-id-mismatch',
    })
  })

  it('rejects unsupported algorithms and malformed keys', async () => {
    const es384 = new Map<number | string, Encodable>(passkey.coseKey)
    es384.set(3, -35)
    expect(await register(passkey, { coseKeyBytes: encodeCbor(es384) })).toEqual({
      verified: false,
      reason: 'unsupported-algorithm',
    })

    const offCurve = new Map<number | string, Encodable>(passkey.coseKey)
    const y = Buffer.from(offCurve.get(-3) as Uint8Array)
    y[31] ^= 0x01
    offCurve.set(-3, y)
    expect(await register(passkey, { coseKeyBytes: encodeCbor(offCurve) })).toEqual({
      verified: false,
      reason: 'malformed-public-key',
    })

    const weakRsa = createPasskey(-257, 1024)
    expect(await register(weakRsa)).toEqual({ verified: false, reason: 'malformed-public-key' })
  })

  it('rejects bad attestation statements', async () => {
    expect(
      await register(passkey, {
        attStmt: () => new Map<number | string, Encodable>([['alg', -7]]),
      }),
    ).toEqual({ verified: false, reason: 'attestation-invalid' })

    expect(
      await register(passkey, {
        fmt: 'packed',
        attStmt: (authData, hash) =>
          new Map<number | string, Encodable>([
            ['alg', -7],
            ['sig', signWith(-7, createPasskey(-7).privateKey, Buffer.concat([authData, hash]))],
          ]),
      }),
    ).toEqual({ verified: false, reason: 'attestation-invalid' })

    expect(
      await register(passkey, {
        fmt: 'packed',
        attStmt: (authData, hash) =>
          new Map<number | string, Encodable>([
            ['alg', -257],
            ['sig', signWith(-7, passkey.privateKey, Buffer.concat([authData, hash]))],
          ]),
      }),
    ).toEqual({ verified: false, reason: 'attestation-invalid' })

    expect(
      await register(passkey, {
        fmt: 'packed',
        attStmt: (authData, hash) =>
          new Map<number | string, Encodable>([
            ['alg', -7],
            ['sig', signWith(-7, passkey.privateKey, Buffer.concat([authData, hash]))],
            ['x5c', [Buffer.from('not a certificate')]],
          ]),
      }),
    ).toEqual({ verified: false, reason: 'attestation-invalid' })

    expect(await register(passkey, { fmt: 'tpm' })).toEqual({
      verified: false,
      reason: 'unsupported-attestation-format',
    })
  })

  it('rejects cross-origin, token-binding and malformed client data', async () => {
    expect(await register(passkey, { clientDataExtra: { crossOrigin: true } })).toEqual({
      verified: false,
      reason: 'cross-origin-not-allowed',
    })
    expect(
      await register(passkey, {
        clientDataExtra: { tokenBinding: { status: 'present', id: 'x' } },
      }),
    ).toEqual({ verified: false, reason: 'token-binding-unsupported' })
    expect(await register(passkey, { clientData: { type: 'webauthn.create' } })).toEqual({
      verified: false,
      reason: 'malformed-client-data',
    })
  })

  it('rejects responses that are not WebAuthn credentials', async () => {
    const expectedChallenge = challenge()
    const valid = registrationResponse(passkey, expectedChallenge)
    const cases: unknown[] = [
      null,
      'string',
      { ...valid, type: 'password' },
      { ...valid, id: 'not base64url!' },
      { ...valid, response: undefined },
      { ...valid, response: { ...valid.response, clientDataJSON: '' } },
      { ...valid, response: { ...valid.response, attestationObject: '***' } },
    ]
    for (const response of cases) {
      const result = await verifyRegistration({
        response: response as typeof valid,
        expectedChallenge,
        expectedOrigin: ORIGIN,
        expectedRpId: RP_ID,
      })
      expect(result).toEqual({ verified: false, reason: 'malformed-response' })
    }
    expect(
      await verifyRegistration({
        response: { ...valid, rawId: randomBytes(32).toString('base64url') },
        expectedChallenge,
        expectedOrigin: ORIGIN,
        expectedRpId: RP_ID,
      }),
    ).toEqual({ verified: false, reason: 'credential-id-mismatch' })
  })

  it('throws (and reports) for expected values that cannot be right', async () => {
    const expectedChallenge = challenge()
    const response = registrationResponse(passkey, expectedChallenge)
    const base = { response, expectedChallenge, expectedOrigin: ORIGIN, expectedRpId: RP_ID }

    await expect(verifyRegistration({ ...base, expectedChallenge: '' })).rejects.toThrow(
      /expectedChallenge/,
    )
    await expect(
      verifyRegistration({ ...base, expectedRpId: 'https://example.com' }),
    ).rejects.toThrow(/rpId/)
    await expect(
      verifyRegistration({ ...base, expectedOrigin: 'https://app.example.com/' }),
    ).rejects.toThrow(/origin/)
    await expect(verifyRegistration({ ...base, expectedOrigin: [] })).rejects.toThrow(/empty/)
    expect(trackBondFailure).toHaveBeenCalledTimes(4)
  })
})

describe('packed attestation with a certificate (x5c)', () => {
  const attestationKey = createPasskey(-7)

  const packedWithCertificate = (
    credential: TestPasskey,
    options: AttestationCertificateOptions & { signer?: TestPasskey; alg?: number } = {},
  ): Parameters<typeof registrationResponse>[2] => ({
    fmt: 'packed',
    attStmt: (authData, hash) =>
      new Map<number | string, Encodable>([
        ['alg', options.alg ?? -7],
        [
          'sig',
          signWith(
            -7,
            (options.signer ?? attestationKey).privateKey,
            Buffer.concat([authData, hash]),
          ),
        ],
        ['x5c', [createAttestationCertificate(attestationKey, options)]],
      ]),
  })

  it.each(ALGORITHMS)(
    'verifies a %s credential attested by a real certificate',
    async (_l, alg) => {
      const credential = keyFor(alg)
      const result = await register(credential, packedWithCertificate(credential))
      expect(result.verified).toBe(true)
      expect(result.credential?.algorithm).toBe(alg)
    },
  )

  it.each([
    ['a CA certificate', { ca: true }],
    ['a certificate without the attestation OU', { organizationalUnit: 'Engineering' }],
    ['a signature from a key other than the certificate', { signer: createPasskey(-7) }],
    ['an alg that does not match the certificate key', { alg: -257 }],
  ])('rejects %s', async (_label, options) => {
    const credential = keyFor(-7)
    expect(await register(credential, packedWithCertificate(credential, options))).toEqual({
      verified: false,
      reason: 'attestation-invalid',
    })
  })
})

describe('verifyAuthentication rejections', () => {
  const passkey = keyFor(-7)

  it.each([
    ['a wrong challenge', 'challenge-mismatch'],
    ['a wrong origin', 'origin-mismatch'],
    ['a wrong rpId', 'rp-id-mismatch'],
    ['a webauthn.create client data type', 'type-mismatch'],
    ['a cleared UP flag', 'user-not-present'],
  ])('resolves { verified: false } for %s', async (label, reason) => {
    const credential = await registeredRecord(passkey)
    const expectedChallenge = challenge()
    const response = authenticationResponse(
      passkey,
      label === 'a wrong challenge' ? challenge() : expectedChallenge,
      {
        origin: label === 'a wrong origin' ? 'https://app.example.com:8443' : undefined,
        rpId: label === 'a wrong rpId' ? 'other.example' : undefined,
        type: label === 'a webauthn.create client data type' ? 'webauthn.create' : undefined,
        flags: label === 'a cleared UP flag' ? FLAGS.UV : undefined,
      },
    )
    expect(
      await verifyAuthentication({
        response,
        credential,
        expectedChallenge,
        expectedOrigin: ORIGIN,
        expectedRpId: RP_ID,
      }),
    ).toEqual({ verified: false, reason })
  })

  it('requires the UV flag only when requireUserVerification is true', async () => {
    const credential = await registeredRecord(passkey)
    expect(await signIn(passkey, credential, { flags: FLAGS.UP })).toEqual({
      verified: true,
      newCounter: 1,
      userVerified: false,
    })
    expect(await signIn(passkey, credential, { flags: FLAGS.UP }, true)).toEqual({
      verified: false,
      reason: 'user-not-verified',
    })
  })

  it('rejects a response for a different credential than the stored record', async () => {
    const credential = await registeredRecord(passkey)
    const other = createPasskey(-7)
    expect(await signIn(other, credential)).toEqual({
      verified: false,
      reason: 'credential-id-mismatch',
    })
  })

  it('accepts a stored COSE public key and checks a stored algorithm', async () => {
    const credential = await registeredRecord(passkey)
    const cose = { ...credential, publicKey: encodeCbor(passkey.coseKey).toString('base64url') }
    expect((await signIn(passkey, cose)).verified).toBe(true)
    await expect(signIn(passkey, { ...credential, algorithm: -8 })).rejects.toThrow(/algorithm/)
  })

  it('throws (and reports) for an unusable stored record', async () => {
    const credential = await registeredRecord(passkey)
    await expect(signIn(passkey, { ...credential, publicKey: 'AAAA' })).rejects.toThrow(/publicKey/)
    await expect(signIn(passkey, { ...credential, counter: -1 })).rejects.toThrow(/counter/)
    await expect(signIn(passkey, { ...credential, id: '' })).rejects.toThrow(/id/)
    expect(trackBondFailure).toHaveBeenCalledTimes(3)
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ bond: 'passkeys-webauthn', operation: 'verifyAuthentication' }),
    )
  })
})

describe('bonding through @molecule/api-passkeys', () => {
  it('runs the registration and sign-in ceremony through the core accessors', async () => {
    core.setProvider(provider)
    const passkey = keyFor(-8)

    const registration = await core.generateRegistrationOptions({
      rpId: RP_ID,
      rpName: 'Example',
      userId: 'user-1',
      userName: 'ada@example.com',
    })
    const registered = await core.verifyRegistration({
      response: registrationResponse(passkey, registration.challenge),
      expectedChallenge: registration.challenge,
      expectedOrigin: [ORIGIN],
      expectedRpId: RP_ID,
    })
    expect(registered.verified).toBe(true)

    const login = await core.generateAuthenticationOptions({ rpId: RP_ID })
    const signedIn = await core.verifyAuthentication({
      response: authenticationResponse(passkey, login.challenge, { signCount: 0 }),
      credential: registered.credential as PasskeyCredentialRecord,
      expectedChallenge: login.challenge,
      expectedOrigin: ORIGIN,
      expectedRpId: RP_ID,
    })
    expect(signedIn).toEqual({ verified: true, newCounter: 0, userVerified: true })
  })
})

describe('@molecule/api-passkeys-webauthn barrel', () => {
  it('exports the provider, config helpers and failure reasons', () => {
    expect(bond.provider).toBe(provider)
    expect(typeof bond.getRpConfig).toBe('function')
    expect(bond.WEBAUTHN_FAILURE_REASONS).toBe(WEBAUTHN_FAILURE_REASONS)
    expect(new Set(WEBAUTHN_FAILURE_REASONS).size).toBe(WEBAUTHN_FAILURE_REASONS.length)
  })
})
