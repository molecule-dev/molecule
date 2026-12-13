import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ProviderModule from '../provider.js'
import type { RateLimitProvider, RateLimitResult } from '../types.js'

let setProvider: typeof ProviderModule.setProvider
let getProvider: typeof ProviderModule.getProvider
let hasProvider: typeof ProviderModule.hasProvider
let check: typeof ProviderModule.check
let consume: typeof ProviderModule.consume
let reset: typeof ProviderModule.reset
let getRemaining: typeof ProviderModule.getRemaining
let refund: typeof ProviderModule.refund
let configure: typeof ProviderModule.configure
let reserveBuckets: typeof ProviderModule.reserveBuckets

const makeResult = (overrides?: Partial<RateLimitResult>): RateLimitResult => ({
  allowed: true,
  remaining: 99,
  total: 100,
  resetAt: new Date('2026-01-01T00:01:00Z'),
  ...overrides,
})

const makeMockProvider = (overrides?: Partial<RateLimitProvider>): RateLimitProvider => ({
  check: vi.fn().mockResolvedValue(makeResult()),
  consume: vi.fn().mockResolvedValue(makeResult({ remaining: 98 })),
  reset: vi.fn().mockResolvedValue(undefined),
  getRemaining: vi.fn().mockResolvedValue(99),
  refund: vi.fn().mockResolvedValue(undefined),
  configure: vi.fn(),
  ...overrides,
})

describe('rate-limit provider', () => {
  beforeEach(async () => {
    vi.resetModules()
    const providerModule = await import('../provider.js')
    setProvider = providerModule.setProvider
    getProvider = providerModule.getProvider
    hasProvider = providerModule.hasProvider
    check = providerModule.check
    consume = providerModule.consume
    reset = providerModule.reset
    getRemaining = providerModule.getRemaining
    refund = providerModule.refund
    configure = providerModule.configure
    reserveBuckets = providerModule.reserveBuckets
  })

  describe('provider management', () => {
    it('should throw when no provider is set', () => {
      expect(() => getProvider()).toThrow(
        "Rate-limit provider not configured. Bond one first using bond('rate-limit', provider).",
      )
    })

    it('should return false when no provider is configured', () => {
      expect(hasProvider()).toBe(false)
    })

    it('should set and get provider', () => {
      const mockProvider = makeMockProvider()
      setProvider(mockProvider)
      expect(getProvider()).toBe(mockProvider)
    })

    it('should return true when provider is configured', () => {
      setProvider(makeMockProvider())
      expect(hasProvider()).toBe(true)
    })
  })

  describe('check', () => {
    it('should throw when no provider is set', async () => {
      await expect(check('key')).rejects.toThrow('Rate-limit provider not configured')
    })

    it('should delegate to provider check', async () => {
      const expected = makeResult()
      const mockCheck = vi.fn().mockResolvedValue(expected)
      setProvider(makeMockProvider({ check: mockCheck }))

      const result = await check('user:123')

      expect(mockCheck).toHaveBeenCalledWith('user:123')
      expect(result).toBe(expected)
    })
  })

  describe('consume', () => {
    it('should throw when no provider is set', async () => {
      await expect(consume('key')).rejects.toThrow('Rate-limit provider not configured')
    })

    it('should delegate to provider consume with default cost', async () => {
      const expected = makeResult({ remaining: 98 })
      const mockConsume = vi.fn().mockResolvedValue(expected)
      setProvider(makeMockProvider({ consume: mockConsume }))

      const result = await consume('user:123')

      expect(mockConsume).toHaveBeenCalledWith('user:123', undefined)
      expect(result).toBe(expected)
    })

    it('should delegate to provider consume with custom cost', async () => {
      const expected = makeResult({ remaining: 95 })
      const mockConsume = vi.fn().mockResolvedValue(expected)
      setProvider(makeMockProvider({ consume: mockConsume }))

      const result = await consume('user:123', 5)

      expect(mockConsume).toHaveBeenCalledWith('user:123', 5)
      expect(result).toBe(expected)
    })

    it('should return disallowed result when limit exceeded', async () => {
      const expected = makeResult({
        allowed: false,
        remaining: 0,
        retryAfter: 30,
      })
      const mockConsume = vi.fn().mockResolvedValue(expected)
      setProvider(makeMockProvider({ consume: mockConsume }))

      const result = await consume('user:123')

      expect(result.allowed).toBe(false)
      expect(result.remaining).toBe(0)
      expect(result.retryAfter).toBe(30)
    })
  })

  describe('reset', () => {
    it('should throw when no provider is set', async () => {
      await expect(reset('key')).rejects.toThrow('Rate-limit provider not configured')
    })

    it('should delegate to provider reset', async () => {
      const mockReset = vi.fn().mockResolvedValue(undefined)
      setProvider(makeMockProvider({ reset: mockReset }))

      await reset('user:123')

      expect(mockReset).toHaveBeenCalledWith('user:123')
    })
  })

  describe('getRemaining', () => {
    it('should throw when no provider is set', async () => {
      await expect(getRemaining('key')).rejects.toThrow('Rate-limit provider not configured')
    })

    it('should delegate to provider getRemaining', async () => {
      const mockGetRemaining = vi.fn().mockResolvedValue(42)
      setProvider(makeMockProvider({ getRemaining: mockGetRemaining }))

      const result = await getRemaining('user:123')

      expect(mockGetRemaining).toHaveBeenCalledWith('user:123')
      expect(result).toBe(42)
    })
  })

  describe('refund', () => {
    it('should throw when no provider is set', async () => {
      await expect(refund('key')).rejects.toThrow('Rate-limit provider not configured')
    })

    it('should delegate to provider refund with default cost', async () => {
      const mockRefund = vi.fn().mockResolvedValue(undefined)
      setProvider(makeMockProvider({ refund: mockRefund }))

      await refund('user:123')

      expect(mockRefund).toHaveBeenCalledWith('user:123', undefined)
    })

    it('should delegate to provider refund with custom cost', async () => {
      const mockRefund = vi.fn().mockResolvedValue(undefined)
      setProvider(makeMockProvider({ refund: mockRefund }))

      await refund('user:123', 3)

      expect(mockRefund).toHaveBeenCalledWith('user:123', 3)
    })
  })

  describe('configure', () => {
    it('should throw when no provider is set', () => {
      expect(() => configure({ windowMs: 60_000, max: 100 })).toThrow(
        'Rate-limit provider not configured',
      )
    })

    it('should delegate to provider configure', () => {
      const mockConfigure = vi.fn()
      setProvider(makeMockProvider({ configure: mockConfigure }))

      const options = { windowMs: 60_000, max: 100, keyPrefix: 'api:' }
      configure(options)

      expect(mockConfigure).toHaveBeenCalledWith(options)
    })
  })

  describe('reserveBuckets', () => {
    it('throws when no provider is bonded and failOpen is false', async () => {
      await expect(reserveBuckets([{ key: 'login:ip:1.2.3.4' }])).rejects.toThrow(
        'Rate-limit provider not configured',
      )
    })

    it('admits with no-op release when no provider is bonded and failOpen is true', async () => {
      const res = await reserveBuckets([{ key: 'login:ip:1.2.3.4' }], { failOpen: true })
      expect(res.allowed).toBe(true)
      expect(res.retryAfter).toBe(0)
      expect(res.results).toEqual([])
      await expect(res.release()).resolves.toBeUndefined()
    })

    it('reserves all buckets and idempotently refunds them on release()', async () => {
      const mockConsume = vi.fn().mockResolvedValue(makeResult({ remaining: 4 }))
      const mockRefund = vi.fn().mockResolvedValue(undefined)
      setProvider(makeMockProvider({ consume: mockConsume, refund: mockRefund }))

      const res = await reserveBuckets([
        { key: 'login:ip:1.2.3.4', windowMs: 900_000, max: 60 },
        { key: 'login:acct:alice', windowMs: 900_000, max: 10, cost: 2 },
      ])

      expect(res.allowed).toBe(true)
      expect(res.retryAfter).toBe(0)
      expect(mockConsume).toHaveBeenNthCalledWith(1, 'login:ip:1.2.3.4', 1, {
        windowMs: 900_000,
        max: 60,
      })
      expect(mockConsume).toHaveBeenNthCalledWith(2, 'login:acct:alice', 2, {
        windowMs: 900_000,
        max: 10,
      })

      await res.release()
      await res.release()
      expect(mockRefund).toHaveBeenCalledTimes(2)
      expect(mockRefund).toHaveBeenCalledWith('login:ip:1.2.3.4', 1)
      expect(mockRefund).toHaveBeenCalledWith('login:acct:alice', 2)
    })

    it('immediately refunds earlier buckets when a later bucket denies', async () => {
      const mockConsume = vi
        .fn()
        .mockResolvedValueOnce(makeResult({ allowed: true, remaining: 59 }))
        .mockResolvedValueOnce(makeResult({ allowed: false, remaining: 0, retryAfter: 420 }))
      const mockRefund = vi.fn().mockResolvedValue(undefined)
      setProvider(makeMockProvider({ consume: mockConsume, refund: mockRefund }))

      const res = await reserveBuckets([
        { key: 'login:ip:1.2.3.4', windowMs: 900_000, max: 60 },
        { key: 'login:acct:alice', windowMs: 900_000, max: 10 },
      ])

      expect(res.allowed).toBe(false)
      expect(res.retryAfter).toBe(420)
      expect(mockRefund).toHaveBeenCalledTimes(1)
      expect(mockRefund).toHaveBeenCalledWith('login:ip:1.2.3.4', 1)

      await res.release()
      expect(mockRefund).toHaveBeenCalledTimes(1)
    })

    it('refunds already-taken buckets when a later consume throws', async () => {
      const mockConsume = vi
        .fn()
        .mockResolvedValueOnce(makeResult({ allowed: true }))
        .mockRejectedValueOnce(new Error('redis down'))
      const mockRefund = vi.fn().mockResolvedValue(undefined)
      setProvider(makeMockProvider({ consume: mockConsume, refund: mockRefund }))

      await expect(reserveBuckets([{ key: 'k1' }, { key: 'k2' }])).rejects.toThrow('redis down')
      expect(mockRefund).toHaveBeenCalledTimes(1)
      expect(mockRefund).toHaveBeenCalledWith('k1', 1)
    })
  })
})
