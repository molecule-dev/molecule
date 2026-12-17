/**
 * Tests for the SSO bond accessors, against the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as sso from '../index.js'
import {
  BOND_TYPE,
  exchangeCode,
  getAuthorizationUrl,
  getProvider,
  hasProvider,
  requireProvider,
  setProvider,
} from '../provider.js'
import type { SsoAuthorizationUrlParams, SsoExchangeResult, SsoProvider } from '../types.js'

const exchanged: SsoExchangeResult = {
  profile: {
    id: 'prof_1',
    idpId: 'idp-user-1',
    email: 'ada@acme.com',
    connectionId: 'conn_1',
    connectionType: 'saml',
    organizationId: 'org_1',
  },
  accessToken: 'sso-access-token',
}

const startParams: SsoAuthorizationUrlParams = {
  redirectUri: 'https://app.example.com/auth/sso/callback',
  state: 'state-123',
  organizationId: 'org_1',
}

/**
 * Builds a provider whose methods are spies.
 * @param overrides - Members to replace.
 * @returns The mock provider.
 */
const createMockProvider = (overrides: Partial<SsoProvider> = {}): SsoProvider => ({
  getAuthorizationUrl: vi
    .fn<SsoProvider['getAuthorizationUrl']>()
    .mockReturnValue('https://sso.example.com/authorize?state=state-123'),
  exchangeCode: vi.fn<SsoProvider['exchangeCode']>().mockResolvedValue(exchanged),
  ...overrides,
})

describe('@molecule/api-sso provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'sso' bond type", () => {
    expect(BOND_TYPE).toBe('sso')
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

    it('requireProvider throws an error naming the sso bond', () => {
      expect(() => requireProvider()).toThrow(/sso/)
    })

    it('getAuthorizationUrl throws instead of building a URL', () => {
      expect(() => getAuthorizationUrl(startParams)).toThrow(/sso/)
    })

    it('exchangeCode rejects (never resolves a profile)', async () => {
      await expect(exchangeCode({ code: 'code-1' })).rejects.toThrow(/sso/)
    })

    it('validateBonds reports the missing sso bond at startup', () => {
      expect(() => validateBonds()).toThrow(/Missing required bond providers: .*sso/)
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

    it('a later setProvider replaces the earlier provider', () => {
      const first = createMockProvider()
      const second = createMockProvider()
      setProvider(first)
      setProvider(second)
      expect(getProvider()).toBe(second)
    })

    it('getAuthorizationUrl delegates the exact params and returns the provider URL', () => {
      const provider = createMockProvider()
      setProvider(provider)

      const params: SsoAuthorizationUrlParams = {
        ...startParams,
        connectionId: 'conn_1',
        domain: 'acme.com',
        loginHint: 'ada@acme.com',
      }
      expect(getAuthorizationUrl(params)).toBe('https://sso.example.com/authorize?state=state-123')
      expect(provider.getAuthorizationUrl).toHaveBeenCalledTimes(1)
      expect(provider.getAuthorizationUrl).toHaveBeenCalledWith(params)
    })

    it('exchangeCode delegates the exact params and resolves the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      const params = { code: 'code-1', redirectUri: startParams.redirectUri }
      await expect(exchangeCode(params)).resolves.toEqual(exchanged)
      expect(provider.exchangeCode).toHaveBeenCalledTimes(1)
      expect(provider.exchangeCode).toHaveBeenCalledWith(params)
    })

    it('exchangeCode propagates a provider rejection unchanged', async () => {
      const failure = new Error('invalid_grant')
      setProvider(
        createMockProvider({
          exchangeCode: vi.fn<SsoProvider['exchangeCode']>().mockRejectedValue(failure),
        }),
      )

      await expect(exchangeCode({ code: 'code-1' })).rejects.toBe(failure)
    })

    it('getAuthorizationUrl propagates a provider error unchanged', () => {
      const failure = new Error('no routing selector')
      setProvider(
        createMockProvider({
          getAuthorizationUrl: vi.fn<SsoProvider['getAuthorizationUrl']>(() => {
            throw failure
          }),
        }),
      )

      expect(() => getAuthorizationUrl(startParams)).toThrow(failure)
    })

    it('exposes the optional connection methods of providers that implement them', async () => {
      const listConnections = vi
        .fn<NonNullable<SsoProvider['listConnections']>>()
        .mockResolvedValue([
          { id: 'conn_1', name: 'Acme Okta', connectionType: 'saml', state: 'active' },
        ])
      const getConnection = vi
        .fn<NonNullable<SsoProvider['getConnection']>>()
        .mockResolvedValue(null)
      setProvider(createMockProvider({ listConnections, getConnection }))

      await expect(getProvider()?.listConnections?.({ organizationId: 'org_1' })).resolves.toEqual([
        { id: 'conn_1', name: 'Acme Okta', connectionType: 'saml', state: 'active' },
      ])
      await expect(getProvider()?.getConnection?.('conn_missing')).resolves.toBeNull()
      expect(listConnections).toHaveBeenCalledWith({ organizationId: 'org_1' })
      expect(getConnection).toHaveBeenCalledWith('conn_missing')
    })
  })

  describe('CSRF and callback guards (every bond gets them)', () => {
    it.each([
      ['empty', ''],
      ['blank', '   '],
    ])('getAuthorizationUrl rejects a %s state before reaching the provider', (_label, state) => {
      const provider = createMockProvider()
      setProvider(provider)

      expect(() => getAuthorizationUrl({ ...startParams, state })).toThrow(TypeError)
      expect(() => getAuthorizationUrl({ ...startParams, state })).toThrow(/non-empty `state`/)
      expect(provider.getAuthorizationUrl).not.toHaveBeenCalled()
    })

    it('getAuthorizationUrl rejects a state that is not a string at runtime', () => {
      const provider = createMockProvider()
      setProvider(provider)
      const params = { ...startParams, state: undefined } as unknown as SsoAuthorizationUrlParams

      expect(() => getAuthorizationUrl(params)).toThrow(TypeError)
      expect(provider.getAuthorizationUrl).not.toHaveBeenCalled()
    })

    it('getAuthorizationUrl rejects an empty redirectUri before reaching the provider', () => {
      const provider = createMockProvider()
      setProvider(provider)

      expect(() => getAuthorizationUrl({ ...startParams, redirectUri: ' ' })).toThrow(
        /needs `redirectUri`/,
      )
      expect(provider.getAuthorizationUrl).not.toHaveBeenCalled()
    })

    it('getAuthorizationUrl checks state even when no provider is bonded', () => {
      expect(() => getAuthorizationUrl({ ...startParams, state: '' })).toThrow(TypeError)
    })

    it.each([
      ['empty', ''],
      ['blank', ' \t'],
    ])('exchangeCode rejects a %s code without calling the provider', async (_label, code) => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(exchangeCode({ code })).rejects.toThrow(TypeError)
      await expect(exchangeCode({ code })).rejects.toThrow(/send the user back to the sign-in page/)
      expect(provider.exchangeCode).not.toHaveBeenCalled()
    })
  })

  describe('package barrel', () => {
    it('re-exports the accessors and the bond type', () => {
      expect(sso.BOND_TYPE).toBe('sso')
      expect(sso.setProvider).toBe(setProvider)
      expect(sso.getProvider).toBe(getProvider)
      expect(sso.hasProvider).toBe(hasProvider)
      expect(sso.requireProvider).toBe(requireProvider)
      expect(sso.getAuthorizationUrl).toBe(getAuthorizationUrl)
      expect(sso.exchangeCode).toBe(exchangeCode)
    })
  })
})
