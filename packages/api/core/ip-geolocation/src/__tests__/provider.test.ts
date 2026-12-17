/**
 * Tests for the IP geolocation bond accessors, against the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as ipGeolocation from '../index.js'
import {
  BOND_TYPE,
  FALLBACK_BATCH_CONCURRENCY,
  getProvider,
  hasProvider,
  lookupIp,
  lookupIpBatch,
  requireProvider,
  setProvider,
} from '../provider.js'
import type { IpGeoLocation, IpGeolocationProvider } from '../types.js'

const google: IpGeoLocation = {
  ip: '8.8.8.8',
  country: 'United States',
  countryCode: 'US',
  city: 'Mountain View',
}

/**
 * Builds a provider whose `lookup` answers `{ ip }` for every address.
 * @param overrides - Members to replace.
 * @returns The mock provider.
 */
const createMockProvider = (
  overrides: Partial<IpGeolocationProvider> = {},
): IpGeolocationProvider => ({
  name: 'mock',
  lookup: vi.fn<IpGeolocationProvider['lookup']>(async (ip) => ({ ip })),
  ...overrides,
})

describe('@molecule/api-ip-geolocation provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'ip-geolocation' bond type", () => {
    expect(BOND_TYPE).toBe('ip-geolocation')
    const provider = createMockProvider()
    setProvider(provider)
    expect(bondGet(BOND_TYPE)).toBe(provider)
  })

  it('re-exports the accessors from the package entry point', () => {
    expect(ipGeolocation.setProvider).toBe(setProvider)
    expect(ipGeolocation.lookupIp).toBe(lookupIp)
    expect(ipGeolocation.lookupIpBatch).toBe(lookupIpBatch)
    expect(typeof ipGeolocation.extractGeoFromHeaders).toBe('function')
    expect(typeof ipGeolocation.normalizeIp).toBe('function')
    expect(typeof ipGeolocation.isBogonIp).toBe('function')
    expect(typeof ipGeolocation.normalizeGeoFields).toBe('function')
  })

  describe('when no provider is bonded', () => {
    it('hasProvider returns false and getProvider returns undefined', () => {
      expect(hasProvider()).toBe(false)
      expect(getProvider()).toBeUndefined()
    })

    it('requireProvider, lookupIp and lookupIpBatch throw naming the bond', async () => {
      expect(() => requireProvider()).toThrow(/ip-geolocation/)
      await expect(lookupIp('8.8.8.8')).rejects.toThrow(/ip-geolocation/)
      await expect(lookupIpBatch(['8.8.8.8'])).rejects.toThrow(/ip-geolocation/)
    })

    it('validateBonds reports the missing ip-geolocation bond at startup', () => {
      expect(() => validateBonds()).toThrow(/Missing required bond providers: .*ip-geolocation/)
    })
  })

  describe('when a provider is bonded', () => {
    it('hasProvider, getProvider and requireProvider return it', () => {
      const provider = createMockProvider()
      setProvider(provider)

      expect(hasProvider()).toBe(true)
      expect(getProvider()).toBe(provider)
      expect(requireProvider()).toBe(provider)
      expect(() => validateBonds()).not.toThrow()
    })

    it('lookupIp delegates to the provider and resolves its answer', async () => {
      const provider = createMockProvider({
        lookup: vi.fn<IpGeolocationProvider['lookup']>().mockResolvedValueOnce(google),
      })
      setProvider(provider)

      await expect(lookupIp('8.8.8.8')).resolves.toEqual(google)
      expect(provider.lookup).toHaveBeenCalledExactlyOnceWith('8.8.8.8')
    })

    it('lookupIp passes a provider rejection through', async () => {
      setProvider(
        createMockProvider({
          lookup: vi.fn<IpGeolocationProvider['lookup']>().mockRejectedValueOnce(new Error('down')),
        }),
      )

      await expect(lookupIp('8.8.8.8')).rejects.toThrow('down')
    })

    it('lookupIpBatch uses the provider batch endpoint when it has one', async () => {
      const lookupBatch = vi
        .fn<NonNullable<IpGeolocationProvider['lookupBatch']>>()
        .mockResolvedValueOnce({ '8.8.8.8': google, nope: null })
      const provider = createMockProvider({ lookupBatch })
      setProvider(provider)

      await expect(lookupIpBatch(['8.8.8.8', 'nope'])).resolves.toEqual({
        '8.8.8.8': google,
        nope: null,
      })
      expect(lookupBatch).toHaveBeenCalledExactlyOnceWith(['8.8.8.8', 'nope'])
      expect(provider.lookup).not.toHaveBeenCalled()
    })
  })

  describe('lookupIpBatch fallback for a provider without lookupBatch', () => {
    it('looks each distinct input up once and keys results by the input string', async () => {
      const provider = createMockProvider({
        lookup: vi.fn<IpGeolocationProvider['lookup']>(async (ip) =>
          ip === 'nope' ? null : { ip },
        ),
      })
      setProvider(provider)

      const result = await lookupIpBatch(['8.8.8.8', '1.1.1.1', '8.8.8.8', 'nope'])

      expect(result).toEqual({
        '8.8.8.8': { ip: '8.8.8.8' },
        '1.1.1.1': { ip: '1.1.1.1' },
        nope: null,
      })
      expect(provider.lookup).toHaveBeenCalledTimes(3)
    })

    it('resolves {} for no inputs without calling the provider', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(lookupIpBatch([])).resolves.toEqual({})
      expect(provider.lookup).not.toHaveBeenCalled()
    })

    it('stores a __proto__ input as an own key instead of touching the prototype', async () => {
      setProvider(
        createMockProvider({ lookup: vi.fn<IpGeolocationProvider['lookup']>(async () => null) }),
      )

      const result = await lookupIpBatch(['__proto__'])

      expect(Object.hasOwn(result, '__proto__')).toBe(true)
      expect(Object.getPrototypeOf(result)).toBe(Object.prototype)
    })

    it(`keeps at most ${FALLBACK_BATCH_CONCURRENCY} lookups in flight`, async () => {
      let inFlight = 0
      let peak = 0
      const provider = createMockProvider({
        lookup: vi.fn<IpGeolocationProvider['lookup']>(async (ip) => {
          inFlight += 1
          peak = Math.max(peak, inFlight)
          await new Promise((resolve) => setTimeout(resolve, 1))
          inFlight -= 1
          return { ip }
        }),
      })
      setProvider(provider)
      const ips = Array.from({ length: 30 }, (_, index) => `10.0.0.${index}`)

      const result = await lookupIpBatch(ips)

      expect(Object.keys(result)).toHaveLength(30)
      expect(provider.lookup).toHaveBeenCalledTimes(30)
      expect(peak).toBe(FALLBACK_BATCH_CONCURRENCY)
    })

    it('rejects on the first failed lookup and starts no further lookups', async () => {
      const lookup = vi.fn<IpGeolocationProvider['lookup']>(async (ip) => {
        if (ip === '10.0.0.0') throw new Error('quota exhausted')
        await new Promise((resolve) => setTimeout(resolve, 5))
        return { ip }
      })
      setProvider(createMockProvider({ lookup }))
      const ips = Array.from({ length: 40 }, (_, index) => `10.0.0.${index}`)

      await expect(lookupIpBatch(ips)).rejects.toThrow('quota exhausted')
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(lookup.mock.calls.length).toBeLessThanOrEqual(FALLBACK_BATCH_CONCURRENCY)
    })
  })
})
