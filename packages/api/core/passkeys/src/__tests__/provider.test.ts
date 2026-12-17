/**
 * Tests for the passkeys bond accessors, against the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as passkeys from '../index.js'
import {
  BOND_TYPE,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  getProvider,
  hasProvider,
  requireProvider,
  setProvider,
  verifyAuthentication,
  verifyRegistration,
} from '../provider.js'
import type {
  AuthenticationOptionsParams,
  PasskeyCeremonyOptions,
  PasskeyCredentialRecord,
  PasskeyProvider,
  RegistrationOptionsParams,
  VerifyAuthenticationParams,
  VerifyAuthenticationResult,
  VerifyRegistrationParams,
  VerifyRegistrationResult,
} from '../types.js'

const credential: PasskeyCredentialRecord = {
  id: 'Y3JlZGVudGlhbC0x',
  publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE',
  counter: 0,
  transports: ['internal', 'hybrid'],
  algorithm: -7,
  deviceType: 'multiDevice',
  backedUp: true,
}

const registrationOptions: PasskeyCeremonyOptions = {
  challenge: 'cmVnaXN0cmF0aW9uLWNoYWxsZW5nZQ',
  options: { challenge: 'cmVnaXN0cmF0aW9uLWNoYWxsZW5nZQ', rp: { id: 'example.com' } },
}

const authenticationOptions: PasskeyCeremonyOptions = {
  challenge: 'YXV0aGVudGljYXRpb24tY2hhbGxlbmdl',
  options: { challenge: 'YXV0aGVudGljYXRpb24tY2hhbGxlbmdl', rpId: 'example.com' },
}

const registered: VerifyRegistrationResult = { verified: true, credential }
const authenticated: VerifyAuthenticationResult = {
  verified: true,
  newCounter: 1,
  userVerified: true,
}

const registrationParams: RegistrationOptionsParams = {
  rpId: 'example.com',
  rpName: 'Example',
  userId: 'user-1',
  userName: 'ada@example.com',
  userDisplayName: 'Ada',
  excludeCredentialIds: [credential.id],
  userVerification: 'required',
  residentKey: 'required',
  timeoutMs: 120_000,
}

const authenticationParams: AuthenticationOptionsParams = {
  rpId: 'example.com',
  allowCredentialIds: [credential.id],
  userVerification: 'preferred',
  timeoutMs: 30_000,
}

const verifyRegistrationParams: VerifyRegistrationParams = {
  response: {
    id: credential.id,
    rawId: credential.id,
    type: 'public-key',
    response: { clientDataJSON: 'e30', attestationObject: 'oA' },
  },
  expectedChallenge: registrationOptions.challenge,
  expectedOrigin: ['https://app.example.com', 'http://localhost:3000'],
  expectedRpId: 'example.com',
  requireUserVerification: true,
}

const verifyAuthenticationParams: VerifyAuthenticationParams = {
  response: {
    id: credential.id,
    rawId: credential.id,
    type: 'public-key',
    response: { clientDataJSON: 'e30', authenticatorData: 'AA', signature: 'AA' },
  },
  credential,
  expectedChallenge: authenticationOptions.challenge,
  expectedOrigin: 'https://app.example.com',
  expectedRpId: 'example.com',
}

const createMockProvider = (overrides: Partial<PasskeyProvider> = {}): PasskeyProvider => ({
  generateRegistrationOptions: vi
    .fn<PasskeyProvider['generateRegistrationOptions']>()
    .mockResolvedValue(registrationOptions),
  verifyRegistration: vi.fn<PasskeyProvider['verifyRegistration']>().mockResolvedValue(registered),
  generateAuthenticationOptions: vi
    .fn<PasskeyProvider['generateAuthenticationOptions']>()
    .mockResolvedValue(authenticationOptions),
  verifyAuthentication: vi
    .fn<PasskeyProvider['verifyAuthentication']>()
    .mockResolvedValue(authenticated),
  ...overrides,
})

describe('@molecule/api-passkeys provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'passkeys' bond type", () => {
    expect(BOND_TYPE).toBe('passkeys')
    const provider = createMockProvider()
    setProvider(provider)
    expect(bondGet(BOND_TYPE)).toBe(provider)
  })

  describe('when no provider is bonded', () => {
    it('hasProvider returns false', () => {
      expect(hasProvider()).toBe(false)
    })

    it('getProvider returns undefined instead of throwing', () => {
      expect(getProvider()).toBeUndefined()
    })

    it('requireProvider throws an error naming the passkeys bond', () => {
      expect(() => requireProvider()).toThrow(/passkeys/)
    })

    it('every ceremony function rejects (never resolves a pass)', async () => {
      await expect(generateRegistrationOptions(registrationParams)).rejects.toThrow(/passkeys/)
      await expect(verifyRegistration(verifyRegistrationParams)).rejects.toThrow(/passkeys/)
      await expect(generateAuthenticationOptions(authenticationParams)).rejects.toThrow(/passkeys/)
      await expect(verifyAuthentication(verifyAuthenticationParams)).rejects.toThrow(/passkeys/)
    })

    it('validateBonds reports the missing passkeys bond at startup', () => {
      expect(() => validateBonds()).toThrow(/Missing required bond providers: .*passkeys/)
    })
  })

  describe('when a provider is bonded', () => {
    it('hasProvider, getProvider and requireProvider return it', () => {
      const provider = createMockProvider()
      setProvider(provider)

      expect(hasProvider()).toBe(true)
      expect(getProvider()).toBe(provider)
      expect(requireProvider()).toBe(provider)
    })

    it('satisfies validateBonds', () => {
      setProvider(createMockProvider())
      expect(() => validateBonds()).not.toThrow()
    })

    it('replaces the previous provider when bonded again', () => {
      const first = createMockProvider()
      const second = createMockProvider()
      setProvider(first)
      setProvider(second)

      expect(requireProvider()).toBe(second)
    })

    it('generateRegistrationOptions passes params unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(generateRegistrationOptions(registrationParams)).resolves.toBe(
        registrationOptions,
      )
      expect(provider.generateRegistrationOptions).toHaveBeenCalledTimes(1)
      expect(provider.generateRegistrationOptions).toHaveBeenCalledWith(registrationParams)
    })

    it('verifyRegistration passes params unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(verifyRegistration(verifyRegistrationParams)).resolves.toBe(registered)
      expect(provider.verifyRegistration).toHaveBeenCalledTimes(1)
      expect(provider.verifyRegistration).toHaveBeenCalledWith(verifyRegistrationParams)
    })

    it('generateAuthenticationOptions passes params unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(generateAuthenticationOptions(authenticationParams)).resolves.toBe(
        authenticationOptions,
      )
      expect(provider.generateAuthenticationOptions).toHaveBeenCalledTimes(1)
      expect(provider.generateAuthenticationOptions).toHaveBeenCalledWith(authenticationParams)
    })

    it('verifyAuthentication passes params unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(verifyAuthentication(verifyAuthenticationParams)).resolves.toBe(authenticated)
      expect(provider.verifyAuthentication).toHaveBeenCalledTimes(1)
      expect(provider.verifyAuthentication).toHaveBeenCalledWith(verifyAuthenticationParams)
    })

    it('resolves a failed verification without throwing', async () => {
      const rejected: VerifyAuthenticationResult = {
        verified: false,
        reason: 'signature-invalid',
      }
      setProvider(
        createMockProvider({
          verifyAuthentication: vi
            .fn<PasskeyProvider['verifyAuthentication']>()
            .mockResolvedValue(rejected),
        }),
      )

      await expect(verifyAuthentication(verifyAuthenticationParams)).resolves.toEqual(rejected)
    })

    it('propagates a provider error instead of reporting a pass', async () => {
      const fault = new Error('stored credential record is unusable')
      setProvider(
        createMockProvider({
          verifyRegistration: vi
            .fn<PasskeyProvider['verifyRegistration']>()
            .mockRejectedValue(fault),
          verifyAuthentication: vi
            .fn<PasskeyProvider['verifyAuthentication']>()
            .mockRejectedValue(fault),
        }),
      )

      await expect(verifyRegistration(verifyRegistrationParams)).rejects.toBe(fault)
      await expect(verifyAuthentication(verifyAuthenticationParams)).rejects.toBe(fault)
    })

    it('reads the bonded provider on each call, not at import time', async () => {
      const first = createMockProvider()
      const second = createMockProvider()
      setProvider(first)
      await generateAuthenticationOptions(authenticationParams)
      setProvider(second)
      await generateAuthenticationOptions(authenticationParams)

      expect(first.generateAuthenticationOptions).toHaveBeenCalledTimes(1)
      expect(second.generateAuthenticationOptions).toHaveBeenCalledTimes(1)
    })
  })
})

describe('@molecule/api-passkeys barrel', () => {
  it('exports exactly the documented runtime surface', () => {
    expect(Object.keys(passkeys).sort()).toEqual([
      'BOND_TYPE',
      'generateAuthenticationOptions',
      'generateRegistrationOptions',
      'getProvider',
      'hasProvider',
      'requireProvider',
      'setProvider',
      'verifyAuthentication',
      'verifyRegistration',
    ])
  })
})
