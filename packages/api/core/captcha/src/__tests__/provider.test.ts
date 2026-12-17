/**
 * Tests for the CAPTCHA bond accessors, against the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as captcha from '../index.js'
import {
  BOND_TYPE,
  getProvider,
  hasProvider,
  requireProvider,
  setProvider,
  verifyCaptcha,
} from '../provider.js'
import type { CaptchaProvider, CaptchaVerifyParams, CaptchaVerifyResult } from '../types.js'

const passed: CaptchaVerifyResult = {
  success: true,
  action: 'signup',
  hostname: 'app.example.com',
  challengeTs: '2026-12-17T15:00:00.000Z',
}

const createMockProvider = (overrides: Partial<CaptchaProvider> = {}): CaptchaProvider => ({
  name: 'mock',
  verify: vi.fn<CaptchaProvider['verify']>().mockResolvedValue(passed),
  ...overrides,
})

describe('@molecule/api-captcha provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'captcha' bond type", () => {
    expect(BOND_TYPE).toBe('captcha')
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

    it('requireProvider throws an error naming the captcha bond', () => {
      expect(() => requireProvider()).toThrow(/captcha/)
    })

    it('verifyCaptcha rejects (never resolves a pass)', async () => {
      await expect(verifyCaptcha({ token: 'token' })).rejects.toThrow(/captcha/)
    })

    it('validateBonds reports the missing captcha bond at startup', () => {
      expect(() => validateBonds()).toThrow(/Missing required bond providers: .*captcha/)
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
      const first = createMockProvider({ name: 'first' })
      const second = createMockProvider({ name: 'second' })
      setProvider(first)
      setProvider(second)

      expect(requireProvider()).toBe(second)
    })

    it('verifyCaptcha passes every param to the provider unchanged and returns its result', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const params: CaptchaVerifyParams = {
        token: 'token-1',
        remoteIp: '203.0.113.7',
        expectedAction: 'signup',
        expectedHostname: 'app.example.com',
        idempotencyKey: '7f9d1c9e-4b7a-4e8f-9a53-0d9d0a3f2b11',
      }

      const result = await verifyCaptcha(params)

      expect(provider.verify).toHaveBeenCalledTimes(1)
      expect(provider.verify).toHaveBeenCalledWith(params)
      expect(result).toBe(passed)
    })

    it('verifyCaptcha resolves a failed verification without throwing', async () => {
      const failed: CaptchaVerifyResult = {
        success: false,
        errorCodes: ['timeout-or-duplicate'],
      }
      setProvider(
        createMockProvider({
          verify: vi.fn<CaptchaProvider['verify']>().mockResolvedValue(failed),
        }),
      )

      await expect(verifyCaptcha({ token: 'spent-token' })).resolves.toEqual(failed)
    })

    it('verifyCaptcha propagates a provider error instead of reporting a pass', async () => {
      const outage = new Error('provider unreachable')
      setProvider(
        createMockProvider({
          verify: vi.fn<CaptchaProvider['verify']>().mockRejectedValue(outage),
        }),
      )

      await expect(verifyCaptcha({ token: 'token' })).rejects.toBe(outage)
    })

    it('exposes the optional site key through the bonded provider', () => {
      setProvider(createMockProvider({ getSiteKey: () => 'site-key-1' }))
      expect(getProvider()?.getSiteKey?.()).toBe('site-key-1')
    })

    it('accepts a provider without getSiteKey', () => {
      setProvider(createMockProvider())
      expect(requireProvider().getSiteKey).toBeUndefined()
    })
  })
})

describe('@molecule/api-captcha barrel', () => {
  it('exports exactly the documented runtime surface', () => {
    expect(Object.keys(captcha).sort()).toEqual([
      'BOND_TYPE',
      'getProvider',
      'hasProvider',
      'requireProvider',
      'setProvider',
      'verifyCaptcha',
    ])
  })
})
