import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RateLimitProvider } from '@molecule/api-rate-limit'

import { provider } from '../provider.js'

describe('@molecule/api-rate-limit-memory', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    provider.configure({ windowMs: 60_000, max: 10 })
  })

  afterEach(async () => {
    // Clean up state between tests
    await provider.reset('test-key')
    await provider.reset('key-a')
    await provider.reset('key-b')
    vi.useRealTimers()
  })

  it('conforms to the RateLimitProvider interface', () => {
    const p: RateLimitProvider = provider
    expect(typeof p.check).toBe('function')
    expect(typeof p.consume).toBe('function')
    expect(typeof p.reset).toBe('function')
    expect(typeof p.getRemaining).toBe('function')
    expect(typeof p.refund).toBe('function')
    expect(typeof p.configure).toBe('function')
  })

  describe('check', () => {
    it('returns allowed=true for a fresh key', async () => {
      const result = await provider.check('test-key')
      expect(result.allowed).toBe(true)
      expect(result.remaining).toBe(10)
      expect(result.total).toBe(10)
      expect(result.resetAt).toBeInstanceOf(Date)
      expect(result.retryAfter).toBeUndefined()
    })

    it('does not consume tokens', async () => {
      await provider.check('test-key')
      await provider.check('test-key')
      await provider.check('test-key')
      const remaining = await provider.getRemaining('test-key')
      expect(remaining).toBe(10)
    })

    it('returns allowed=false when limit is exhausted', async () => {
      // Exhaust the limit
      for (let i = 0; i < 10; i++) {
        await provider.consume('test-key')
      }
      const result = await provider.check('test-key')
      expect(result.allowed).toBe(false)
      expect(result.remaining).toBe(0)
      expect(result.retryAfter).toBeGreaterThan(0)
    })
  })

  describe('consume', () => {
    it.each([NaN, Infinity, -1, 0, 0.5])(
      'rejects invalid cost %s without changing the budget',
      async (cost) => {
        await provider.consume('test-key', 4)
        await expect(provider.consume('test-key', cost)).rejects.toThrow(RangeError)
        expect(await provider.getRemaining('test-key')).toBe(6)
      },
    )
    it('decrements remaining tokens', async () => {
      const result = await provider.consume('test-key')
      expect(result.allowed).toBe(true)
      expect(result.remaining).toBe(9)
      expect(result.total).toBe(10)
    })

    it('rejects when limit is reached', async () => {
      for (let i = 0; i < 10; i++) {
        await provider.consume('test-key')
      }
      const result = await provider.consume('test-key')
      expect(result.allowed).toBe(false)
      expect(result.remaining).toBe(0)
      expect(result.retryAfter).toBeGreaterThan(0)
    })

    it('supports custom cost', async () => {
      const result = await provider.consume('test-key', 5)
      expect(result.allowed).toBe(true)
      expect(result.remaining).toBe(5)
    })

    it('rejects when cost exceeds remaining', async () => {
      await provider.consume('test-key', 8)
      const result = await provider.consume('test-key', 5)
      expect(result.allowed).toBe(false)
      expect(result.remaining).toBe(2)
    })

    it('defaults cost to 1', async () => {
      await provider.consume('test-key')
      const remaining = await provider.getRemaining('test-key')
      expect(remaining).toBe(9)
    })
  })

  describe('reset', () => {
    it('clears the bucket for a key', async () => {
      await provider.consume('test-key', 5)
      expect(await provider.getRemaining('test-key')).toBe(5)

      await provider.reset('test-key')
      expect(await provider.getRemaining('test-key')).toBe(10)
    })

    it('does not affect other keys', async () => {
      await provider.consume('key-a', 3)
      await provider.consume('key-b', 7)

      await provider.reset('key-a')
      expect(await provider.getRemaining('key-a')).toBe(10)
      expect(await provider.getRemaining('key-b')).toBe(3)
    })
  })

  describe('refund', () => {
    it.each([NaN, Infinity, 1.5])(
      'rejects invalid refund %s without changing the budget',
      async (cost) => {
        await provider.consume('test-key', 4)
        await expect(provider.refund('test-key', cost)).rejects.toThrow(RangeError)
        expect(await provider.getRemaining('test-key')).toBe(6)
      },
    )
    it('un-consumes a token, restoring remaining budget', async () => {
      await provider.consume('test-key', 5)
      expect(await provider.getRemaining('test-key')).toBe(5)

      await provider.refund('test-key')
      expect(await provider.getRemaining('test-key')).toBe(6)
    })

    it('supports a custom cost', async () => {
      await provider.consume('test-key', 8)
      await provider.refund('test-key', 3)
      expect(await provider.getRemaining('test-key')).toBe(5)
    })

    it('never restores above max (floors consumed at zero)', async () => {
      await provider.consume('test-key', 2)
      await provider.refund('test-key', 5)
      expect(await provider.getRemaining('test-key')).toBe(10)
    })

    it('is a no-op for an unknown key', async () => {
      await provider.refund('never-seen')
      expect(await provider.getRemaining('never-seen')).toBe(10)
    })

    it('is a no-op for a non-positive cost', async () => {
      await provider.consume('test-key', 4)
      await provider.refund('test-key', 0)
      expect(await provider.getRemaining('test-key')).toBe(6)
    })

    it('does not affect other keys', async () => {
      await provider.consume('key-a', 4)
      await provider.consume('key-b', 6)

      await provider.refund('key-a', 2)
      expect(await provider.getRemaining('key-a')).toBe(8)
      expect(await provider.getRemaining('key-b')).toBe(4)
    })
  })

  describe('getRemaining', () => {
    it('returns max for a fresh key', async () => {
      expect(await provider.getRemaining('test-key')).toBe(10)
    })

    it('returns correct count after consumption', async () => {
      await provider.consume('test-key', 3)
      expect(await provider.getRemaining('test-key')).toBe(7)
    })

    it('returns 0 when fully consumed', async () => {
      await provider.consume('test-key', 10)
      expect(await provider.getRemaining('test-key')).toBe(0)
    })
  })

  describe('configure', () => {
    it.each([
      { windowMs: 0, max: 1 },
      { windowMs: 1, max: NaN },
    ])('rejects invalid limits atomically', async (options) => {
      expect(() => provider.configure(options)).toThrow(RangeError)
      expect((await provider.check('test-key')).total).toBe(10)
    })
    it('updates window and max settings', async () => {
      provider.configure({ windowMs: 30_000, max: 5 })
      const result = await provider.check('test-key')
      expect(result.total).toBe(5)
      expect(result.remaining).toBe(5)
    })

    it('applies keyPrefix to all subsequent operations', async () => {
      provider.configure({ windowMs: 60_000, max: 10, keyPrefix: 'api' })
      await provider.consume('test-key', 3)
      expect(await provider.getRemaining('test-key')).toBe(7)

      // Reset prefix and check the raw key is untouched
      provider.configure({ windowMs: 60_000, max: 10, keyPrefix: undefined })
      expect(await provider.getRemaining('test-key')).toBe(10)
    })

    it('applies per-call consume() overrides without mutating global config', async () => {
      provider.configure({ windowMs: 60_000, max: 100 })
      const strict = await provider.consume('auth:acct:a', 1, { windowMs: 900_000, max: 2 })
      expect(strict.allowed).toBe(true)
      expect(strict.total).toBe(2)
      expect(strict.remaining).toBe(1)

      const other = await provider.consume('resource:comment:1')
      expect(other.allowed).toBe(true)
      expect(other.total).toBe(100)
      expect(other.remaining).toBe(99)
    })

    it('honors per-bucket windowMs and max in refund(), check(), and getRemaining() after the global window passes', async () => {
      provider.configure({ windowMs: 60_000, max: 100 })
      const opts = { windowMs: 900_000, max: 5 }
      const first = await provider.consume('long-window', 1, opts)
      expect(first.remaining).toBe(4)
      expect(first.total).toBe(5)

      // Advance past the 60s global window while still inside the 15-minute bucket window
      vi.advanceTimersByTime(61_000)

      // check() and getRemaining() must read the bucket's own window/max and never evict it
      const checked = await provider.check('long-window')
      expect(checked.allowed).toBe(true)
      expect(checked.total).toBe(5)
      expect(checked.remaining).toBe(4)
      expect(await provider.getRemaining('long-window')).toBe(4)

      // refund() must still succeed within the bucket's 15-minute window
      await provider.refund('long-window')
      const afterRefund = await provider.consume('long-window', 1, opts)
      expect(afterRefund.remaining).toBe(4)
      expect(afterRefund.total).toBe(5)

      // Cleanup
      await provider.reset('long-window')
    })
  })

  describe('window expiry', () => {
    it('resets bucket after window expires', async () => {
      await provider.consume('test-key', 10)
      expect(await provider.getRemaining('test-key')).toBe(0)

      // Advance past the window
      vi.advanceTimersByTime(61_000)

      expect(await provider.getRemaining('test-key')).toBe(10)
    })

    it('provides correct resetAt timestamp', async () => {
      const now = Date.now()
      const result = await provider.consume('test-key')
      const expectedReset = now + 60_000
      expect(result.resetAt.getTime()).toBeCloseTo(expectedReset, -2)
    })
  })

  describe('key isolation', () => {
    it('preserves active limits at capacity and admits new keys as space becomes available', async () => {
      vi.resetModules()
      const { provider: isolated } = await import('../provider.js')
      isolated.configure({ windowMs: 1_000, max: 2 })
      await isolated.check('read-only')
      await isolated.getRemaining('read-only-remaining')
      await isolated.consume('oversized', 3)
      await isolated.consume('earliest', 2)
      const expiry = Date.now() + 1_000
      vi.setSystemTime(Date.now() + 10)
      for (let i = 1; i < 10_000; i++) {
        expect((await isolated.consume(String(i))).allowed).toBe(true)
      }
      expect(await isolated.check('new')).toMatchObject({ allowed: false, remaining: 0 })
      expect(await isolated.getRemaining('new')).toBe(0)
      expect(await isolated.consume('new')).toMatchObject({
        allowed: false,
        resetAt: new Date(expiry),
      })
      expect((await isolated.consume('earliest')).allowed).toBe(false)
      expect((await isolated.consume('1')).allowed).toBe(true)
      vi.setSystemTime(expiry)
      expect((await isolated.consume('new')).allowed).toBe(true)
      expect((await isolated.consume('another')).allowed).toBe(false)
      await isolated.refund('new')
      expect((await isolated.consume('another')).allowed).toBe(true)
    })
    it('tracks separate keys independently', async () => {
      await provider.consume('key-a', 2)
      await provider.consume('key-b', 8)

      expect(await provider.getRemaining('key-a')).toBe(8)
      expect(await provider.getRemaining('key-b')).toBe(2)
    })

    it('isolates per-scope bucket caps so flooding one scope cannot DoS unrelated routes', async () => {
      vi.resetModules()
      const { provider: isolated } = await import('../provider.js')
      isolated.configure({ windowMs: 60_000, max: 5 })

      // Flood 2,000 keys in the unauthenticated login scope to hit its per-scope cap.
      for (let i = 0; i < 2_000; i++) {
        expect((await isolated.consume(`login:acct:attacker-${i}`)).allowed).toBe(true)
      }
      // Next new key in the flooded scope is rejected...
      expect((await isolated.consume('login:acct:attacker-overflow')).allowed).toBe(false)

      // ...but unrelated scopes (webhooks, authenticated mail writes) stay completely available!
      expect((await isolated.consume('webhook:mailgun:1.2.3.4')).allowed).toBe(true)
      expect((await isolated.consume('resource:mail:user-123')).allowed).toBe(true)
    })

    it('never allows flooding multiple distinct scopes (>10k total buckets) to starve another scope', async () => {
      const { createProvider } = await import('../provider.js')
      const isolated = createProvider({ windowMs: 60_000, max: 5, maxBucketsPerScope: 50 })

      // Flood 6 distinct scopes (300 keys, well past any single scope cap).
      for (const scope of [
        'login:acct',
        'login:ip',
        'signup:ip',
        'auth:auth',
        '2fa:ip',
        'reset:ip',
      ]) {
        for (let i = 0; i < 50; i++) {
          expect((await isolated.consume(`${scope}:attacker-${i}`)).allowed).toBe(true)
        }
        expect((await isolated.consume(`${scope}:overflow`)).allowed).toBe(false)
      }

      // Unrelated scopes still have their full independent capacity!
      expect((await isolated.consume('webhook:mailgun:198.51.100.7')).allowed).toBe(true)
      expect((await isolated.consume('resource:mail:write:actor:user-1')).allowed).toBe(true)
    })

    it('normalizes IPv6 /64 prefixes and IPv4-mapped IPv6 addresses in IP-keyed buckets', async () => {
      const { createProvider, normalizeRateLimitIp } = await import('../provider.js')
      expect(normalizeRateLimitIp('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64')
      expect(normalizeRateLimitIp('[2001:db8:1:2:ffff::99]')).toBe('2001:db8:1:2::/64')
      expect(normalizeRateLimitIp('::ffff:203.0.113.5')).toBe('203.0.113.5')

      const isolated = createProvider({ windowMs: 60_000, max: 2 })
      // Rotating interface IDs inside the same /64 share one bucket.
      expect((await isolated.consume('login:ip:2001:db8:1:2::1')).remaining).toBe(1)
      expect((await isolated.consume('login:ip:2001:db8:1:2::2')).remaining).toBe(0)
      expect((await isolated.consume('login:ip:2001:db8:1:2::dead:beef')).allowed).toBe(false)

      // Different /64 gets its own bucket.
      expect((await isolated.consume('login:ip:2001:db8:1:3::1')).allowed).toBe(true)

      // IPv4-mapped IPv6 shares the IPv4 bucket.
      expect((await isolated.consume('webhook:mailgun:203.0.113.5')).remaining).toBe(1)
      expect((await isolated.consume('webhook:mailgun:::ffff:203.0.113.5')).remaining).toBe(0)
      expect((await isolated.consume('webhook:mailgun:203.0.113.5')).allowed).toBe(false)

      // Opting out preserves distinct IPv6 buckets.
      const exact = createProvider({ windowMs: 60_000, max: 1, normalizeIpv6Prefix: false })
      expect((await exact.consume('login:ip:2001:db8:1:2::1')).allowed).toBe(true)
      expect((await exact.consume('login:ip:2001:db8:1:2::2')).allowed).toBe(true)
    })

    it('reclaims expired scopes once their windows lapse so new scopes are not stuck in overflow', async () => {
      const { createProvider } = await import('../provider.js')
      const isolated = createProvider({
        windowMs: 1_000,
        max: 5,
        maxBucketsPerScope: 2,
        maxScopes: 2,
      })

      // Saturate maxScopes with 2 temporary scopes, then fill overflow as well.
      expect((await isolated.consume('temp1:ip:1.1.1.1')).allowed).toBe(true)
      expect((await isolated.consume('temp2:ip:2.2.2.2')).allowed).toBe(true)
      expect((await isolated.consume('temp3:ip:3.3.3.3')).allowed).toBe(true)
      expect((await isolated.consume('temp4:ip:4.4.4.4')).allowed).toBe(true)
      expect((await isolated.consume('temp5:ip:5.5.5.5')).allowed).toBe(false)

      // Advance past the window so all flooded scopes expire; new scopes get dedicated slots again.
      vi.advanceTimersByTime(1_500)
      expect((await isolated.consume('billing:actor:user-1')).allowed).toBe(true)
      expect((await isolated.consume('billing:actor:user-2')).allowed).toBe(true)
      expect((await isolated.consume('mail:actor:user-1')).allowed).toBe(true)
      expect((await isolated.consume('mail:actor:user-2')).allowed).toBe(true)
    })
  })
})
