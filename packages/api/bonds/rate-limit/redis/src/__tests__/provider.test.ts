import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RateLimitProvider } from '@molecule/api-rate-limit'

// Mock ioredis before importing
const mockZremrangebyscore = vi.fn()
const mockZremrangebyrank = vi.fn()
const mockZcard = vi.fn()
const mockZadd = vi.fn()
const mockPexpire = vi.fn()
const mockDel = vi.fn()
const mockOn = vi.fn()
const mockEval = vi.fn()
const trackFailure = vi.hoisted(() => vi.fn())
vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: trackFailure,
}))

const mockPipelineInstance = {
  zremrangebyscore: vi.fn().mockReturnThis(),
  zcard: vi.fn().mockReturnThis(),
  zadd: vi.fn().mockReturnThis(),
  pexpire: vi.fn().mockReturnThis(),
  exec: vi.fn().mockResolvedValue([
    [null, 0], // zremrangebyscore result
    [null, 0], // zcard result
  ]),
}

const mockPipeline = vi.fn().mockReturnValue(mockPipelineInstance)

vi.mock('ioredis', () => {
  const MockRedis = vi.fn(function () {
    return {
      zremrangebyscore: mockZremrangebyscore,
      zremrangebyrank: mockZremrangebyrank,
      zcard: mockZcard,
      zadd: mockZadd,
      pexpire: mockPexpire,
      del: mockDel,
      on: mockOn,
      eval: mockEval,
      pipeline: mockPipeline,
    }
  })

  return {
    Redis: MockRedis,
    default: MockRedis,
  }
})

describe('@molecule/api-rate-limit-redis', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.clearAllMocks()
    process.env = { ...originalEnv }
    delete process.env.REDIS_RATE_LIMIT_FAIL_MODE

    // Reset pipeline mock to default (empty window)
    mockPipelineInstance.exec.mockResolvedValue([
      [null, 0], // zremrangebyscore
      [null, 0], // zcard — 0 entries in window
    ])

    // Default eval reply: allowed, resulting count of 1.
    mockEval.mockResolvedValue([1, 1])
  })

  afterEach(() => {
    process.env = originalEnv
    vi.resetModules()
  })

  describe('createProvider()', () => {
    it('should create a provider with default config', async () => {
      const { Redis } = await import('ioredis')
      const { createProvider } = await import('../provider.js')

      const provider = createProvider()

      expect(provider).toBeDefined()
      expect(Redis).toHaveBeenCalled()
    })

    it('should create provider with REDIS_URL', async () => {
      process.env.REDIS_URL = 'redis://localhost:6379'
      vi.resetModules()

      const { Redis } = await import('ioredis')
      const { createProvider } = await import('../provider.js')

      createProvider()

      expect(Redis).toHaveBeenCalledWith('redis://localhost:6379', { keyPrefix: 'rl:' })
    })

    it('should create provider with custom options', async () => {
      vi.resetModules()

      const { Redis } = await import('ioredis')
      const { createProvider } = await import('../provider.js')

      createProvider({
        host: 'custom-host',
        port: 6380,
        password: 'secret',
        db: 1,
        keyPrefix: 'custom:',
      })

      expect(Redis).toHaveBeenCalledWith({
        host: 'custom-host',
        port: 6380,
        password: 'secret',
        db: 1,
        keyPrefix: 'custom:',
      })
    })

    it('should use environment variables as defaults', async () => {
      process.env.REDIS_HOST = 'env-host'
      process.env.REDIS_PORT = '6381'
      process.env.REDIS_PASSWORD = 'env-secret'
      vi.resetModules()

      const { Redis } = await import('ioredis')
      const { createProvider } = await import('../provider.js')

      createProvider()

      expect(Redis).toHaveBeenCalledWith({
        host: 'env-host',
        port: 6381,
        password: 'env-secret',
        db: 0,
        keyPrefix: 'rl:',
      })
    })
  })

  describe('interface conformance', () => {
    it('conforms to the RateLimitProvider interface', async () => {
      const { createProvider } = await import('../provider.js')
      const p: RateLimitProvider = createProvider()

      expect(typeof p.check).toBe('function')
      expect(typeof p.consume).toBe('function')
      expect(typeof p.reset).toBe('function')
      expect(typeof p.getRemaining).toBe('function')
      expect(typeof p.refund).toBe('function')
      expect(typeof p.configure).toBe('function')
    })
  })

  describe('check()', () => {
    it('returns allowed=true when under the limit', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      // 0 entries in window
      mockPipelineInstance.exec.mockResolvedValueOnce([
        [null, 0],
        [null, 0],
      ])

      const result = await provider.check('test-key')

      expect(result.allowed).toBe(true)
      expect(result.remaining).toBe(10)
      expect(result.total).toBe(10)
      expect(result.resetAt).toBeInstanceOf(Date)
      expect(result.retryAfter).toBeUndefined()
    })

    it('returns allowed=false when at the limit', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      // 10 entries in window (at limit)
      mockPipelineInstance.exec.mockResolvedValueOnce([
        [null, 0],
        [null, 10],
      ])

      const result = await provider.check('test-key')

      expect(result.allowed).toBe(false)
      expect(result.remaining).toBe(0)
      expect(result.retryAfter).toBeGreaterThan(0)
    })

    it('does not add entries to Redis', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      mockPipelineInstance.exec.mockResolvedValueOnce([
        [null, 0],
        [null, 3],
      ])

      await provider.check('test-key')

      // Only one pipeline call (for count), no zadd calls
      expect(mockPipeline).toHaveBeenCalledTimes(1)
      expect(mockPipelineInstance.zadd).not.toHaveBeenCalled()
    })
  })

  describe('consume()', () => {
    it('bounds admitted work per script even for large budgets', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 1_500 })
      await expect(provider.consume('key', 1_001)).rejects.toThrow(RangeError)
      expect(mockEval).not.toHaveBeenCalled()
      mockEval.mockResolvedValueOnce([1, 1_000])
      expect((await provider.consume('key', 1_000)).remaining).toBe(500)
      mockEval.mockResolvedValueOnce([0, 1_000])
      expect((await provider.consume('key', 1_501)).allowed).toBe(false)
    })
    it('adds entries and returns allowed=true when under limit', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      // Atomic script reply: allowed, resulting count of 1.
      mockEval.mockResolvedValueOnce([1, 1])

      const result = await provider.consume('test-key')

      expect(result.allowed).toBe(true)
      expect(result.remaining).toBe(9)
      expect(result.total).toBe(10)
    })

    it('uses a single atomic EVAL (no separate read-then-write round trips)', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      mockEval.mockResolvedValueOnce([1, 1])

      await provider.consume('test-key')

      // Exactly one server-side script invocation — and it never falls back to
      // the non-atomic check-then-act pipeline path for the mutating operation.
      expect(mockEval).toHaveBeenCalledTimes(1)
      expect(mockPipeline).not.toHaveBeenCalled()

      const [script, numkeys, key] = mockEval.mock.calls[0]
      expect(typeof script).toBe('string')
      // The script must prune, count, and conditionally insert all in one place.
      expect(script).toContain('ZREMRANGEBYSCORE')
      expect(script).toContain('ZCARD')
      expect(script).toContain('ZADD')
      expect(script).toContain('PEXPIRE')
      expect(numkeys).toBe(1)
      expect(key).toBe('test-key')
    })

    it('rejects when consuming would exceed the limit', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      // Script rejects without mutating: not allowed, current count 10.
      mockEval.mockResolvedValueOnce([0, 10])

      const result = await provider.consume('test-key')

      expect(result.allowed).toBe(false)
      expect(result.remaining).toBe(0)
      expect(result.retryAfter).toBeGreaterThan(0)
    })

    it('supports custom cost', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      // Allowed, resulting count of 5 (cost 5 from empty window).
      mockEval.mockResolvedValueOnce([1, 5])

      const result = await provider.consume('test-key', 5)

      expect(result.allowed).toBe(true)
      expect(result.remaining).toBe(5)

      // One request ID keeps the EVAL payload independent of the requested cost.
      const args = mockEval.mock.calls[0]
      expect(args[6]).toBe('5') // cost arg
      expect(args.length).toBe(9)
      expect(args[8]).toEqual(expect.any(String))
    })

    it('rejects when cost exceeds remaining', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      // Script rejects: not allowed, current count 8 (8 + 5 > 10).
      mockEval.mockResolvedValueOnce([0, 8])

      const result = await provider.consume('test-key', 5)

      expect(result.allowed).toBe(false)
      expect(result.remaining).toBe(2)
    })

    it('passes the window length to the script for PEXPIRE', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      mockEval.mockResolvedValueOnce([1, 1])

      await provider.consume('test-key')

      // windowMs is ARGV[5] (index 7 in the eval call args).
      const args = mockEval.mock.calls[0]
      expect(args[7]).toBe('60000')
    })

    it('denies by default on a malformed reply and logs the error', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      mockEval.mockResolvedValueOnce(null)

      const result = await provider.consume('test-key')

      expect(result.allowed).toBe(false)
      expect(errorSpy).toHaveBeenCalled()
      errorSpy.mockRestore()
    })

    it('does not overshoot the limit under concurrent requests (atomicity)', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      const max = 5
      provider.configure({ windowMs: 60_000, max })

      // Model a real Redis sorted set whose prune/count/insert run atomically
      // inside a single EVAL invocation — exactly the server-side guarantee the
      // Lua script provides. The OLD check-then-act implementation read count
      // via one round trip and inserted via another, so N concurrent calls all
      // observed count=0 and were admitted, overshooting `max`.
      const store = new Map<string, number>()
      mockEval.mockImplementation(
        async (
          _script: string,
          _numkeys: number,
          _key: string,
          windowStart: string,
          now: string,
          maxArg: string,
          cost: string,
          _windowMs: string,
          requestId: string,
        ) => {
          const ws = Number(windowStart)
          for (const [member, score] of store) {
            if (score <= ws) store.delete(member)
          }
          const count = store.size
          const c = Number(cost)
          if (count + c > Number(maxArg)) {
            return [0, count]
          }
          for (let i = 1; i <= c; i++) {
            store.set(`${requestId}:${i}`, Number(now))
          }
          return [1, count + c]
        },
      )

      const attempts = max + 7
      const results = await Promise.all(
        Array.from({ length: attempts }, () => provider.consume('login:1.2.3.4')),
      )

      const allowedCount = results.filter((r) => r.allowed).length
      expect(allowedCount).toBe(max)
      expect(store.size).toBe(max)
    })
  })

  describe('reset()', () => {
    it('deletes the sorted set key', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()

      await provider.reset('test-key')

      expect(mockDel).toHaveBeenCalledWith('test-key')
    })
  })

  describe('refund()', () => {
    it('removes the single most-recent member via ZREMRANGEBYRANK by default', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      await provider.refund('test-key')

      expect(mockZremrangebyrank).toHaveBeenCalledWith('test-key', -1, -1)
    })

    it('removes the `cost` most-recent members for a custom cost', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      await provider.refund('test-key', 3)

      expect(mockZremrangebyrank).toHaveBeenCalledWith('test-key', -3, -1)
    })

    it('applies the configured keyPrefix', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10, keyPrefix: 'api' })

      await provider.refund('test-key')

      expect(mockZremrangebyrank).toHaveBeenCalledWith('api:test-key', -1, -1)
    })

    it('is a no-op (no command) for a non-positive cost — never wipes the window', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      await provider.refund('test-key', 0)

      expect(mockZremrangebyrank).not.toHaveBeenCalled()
    })

    it('logs and does not throw when Redis errors', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      mockZremrangebyrank.mockRejectedValueOnce(new Error('ECONNREFUSED'))

      await expect(provider.refund('test-key')).resolves.toBeUndefined()
      expect(warnSpy).toHaveBeenCalled()
      warnSpy.mockRestore()
    })
  })

  describe('getRemaining()', () => {
    it('returns max for a fresh key', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      mockPipelineInstance.exec.mockResolvedValueOnce([
        [null, 0],
        [null, 0],
      ])

      const remaining = await provider.getRemaining('test-key')

      expect(remaining).toBe(10)
    })

    it('returns correct count after consumption', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      // 3 entries in window
      mockPipelineInstance.exec.mockResolvedValueOnce([
        [null, 0],
        [null, 3],
      ])

      const remaining = await provider.getRemaining('test-key')

      expect(remaining).toBe(7)
    })

    it('returns 0 when fully consumed', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      mockPipelineInstance.exec.mockResolvedValueOnce([
        [null, 0],
        [null, 10],
      ])

      const remaining = await provider.getRemaining('test-key')

      expect(remaining).toBe(0)
    })
  })

  describe('configure()', () => {
    it('updates window and max settings', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 30_000, max: 5 })

      mockPipelineInstance.exec.mockResolvedValueOnce([
        [null, 0],
        [null, 0],
      ])

      const result = await provider.check('test-key')

      expect(result.total).toBe(5)
      expect(result.remaining).toBe(5)
    })

    it('applies keyPrefix to operations', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10, keyPrefix: 'api' })

      mockPipelineInstance.exec.mockResolvedValueOnce([
        [null, 0],
        [null, 0],
      ])

      await provider.check('test-key')

      // Should have called pipeline with prefixed key
      expect(mockPipelineInstance.zremrangebyscore).toHaveBeenCalledWith(
        'api:test-key',
        0,
        expect.any(Number),
      )
    })
  })

  describe('error handling', () => {
    it('reports all backend failures without transmitting keys or Redis command arguments', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      const key = 'private-test-identifier'
      const cause = new TypeError(`backend echoed ${key}`)
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
      const warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        mockOn.mock.calls.find(([event]) => event === 'error')![1](cause)
        mockPipelineInstance.exec.mockResolvedValueOnce([
          [cause, null],
          [null, 0],
        ])
        expect((await provider.check(key)).allowed).toBe(false)
        mockEval.mockRejectedValueOnce(cause)
        expect((await provider.consume(key)).allowed).toBe(false)
        mockPipelineInstance.exec.mockRejectedValueOnce(cause)
        expect(await provider.getRemaining(key)).toBe(0)
        mockDel.mockRejectedValueOnce(cause)
        await expect(provider.reset(key)).rejects.toBe(cause)
        mockZremrangebyrank.mockRejectedValueOnce(cause)
        await expect(provider.refund(key)).resolves.toBeUndefined()
        expect(trackFailure.mock.calls.map(([event]) => event.operation)).toEqual([
          'connect',
          'check',
          'consume',
          'getRemaining',
          'reset',
          'refund',
        ])
        for (const [event] of trackFailure.mock.calls) {
          expect(event.bond).toBe('rate-limit-redis')
          expect(event.error.name).toBe('TypeError')
          expect(event.error.message).not.toContain(key)
        }
        for (const [message, context] of [...errorLog.mock.calls, ...warnLog.mock.calls]) {
          expect(message).not.toContain(key)
          expect(context.error.message).not.toContain(key)
        }
      } finally {
        errorLog.mockRestore()
        warnLog.mockRestore()
      }
    })

    it('reports client construction failures and preserves the original error', async () => {
      const { Redis } = await import('ioredis')
      const { createProvider } = await import('../provider.js')
      const cause = new Error('invalid connection settings')
      vi.mocked(Redis).mockImplementationOnce(function () {
        throw cause
      })
      expect(() => createProvider()).toThrow(cause)
      expect(trackFailure).toHaveBeenCalledWith(expect.objectContaining({ operation: 'connect' }))
    })

    it('rejects invalid limits and costs before issuing Redis commands', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      expect(() => provider.configure({ windowMs: 0, max: 1 })).toThrow(RangeError)
      expect(() => provider.configure({ windowMs: 1, max: NaN })).toThrow(RangeError)
      for (const cost of [-1, 0, NaN, 1.5, Infinity]) {
        await expect(provider.consume('key', cost)).rejects.toThrow(RangeError)
      }
      for (const cost of [NaN, 1.5, Infinity]) {
        await expect(provider.refund('key', cost)).rejects.toThrow(RangeError)
      }
      expect(mockEval).not.toHaveBeenCalled()
      expect(mockZremrangebyrank).not.toHaveBeenCalled()
      expect(trackFailure).not.toHaveBeenCalled()
    })

    it('reports malformed Redis counters instead of interpreting them as a decision', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        mockPipelineInstance.exec.mockResolvedValueOnce([
          [null, 0],
          [null, null],
        ])
        expect((await provider.check('key')).allowed).toBe(false)
        for (const reply of [[1], [1, null], [7, 0], [1, 101]]) {
          mockEval.mockResolvedValueOnce(reply)
          expect((await provider.consume('key')).allowed).toBe(false)
        }
        expect(trackFailure).toHaveBeenCalledTimes(5)
      } finally {
        log.mockRestore()
      }
    })
    it('denies when pipeline returns null results', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      mockPipelineInstance.exec.mockResolvedValueOnce(null)

      const result = await provider.check('test-key')

      expect(result.allowed).toBe(false)
      expect(result.remaining).toBe(0)
    })

    it('denies when pipeline returns an error', async () => {
      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      mockPipelineInstance.exec.mockResolvedValueOnce([
        [null, 0],
        [new Error('Redis error'), null],
      ])

      const result = await provider.check('test-key')

      expect(result.allowed).toBe(false)
      expect(result.remaining).toBe(0)
    })
  })

  describe('failMode (Redis backend errors)', () => {
    it('honors the budget of the original request when reconfigured during an outage', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const { createProvider } = await import('../provider.js')
        const provider = createProvider({ failMode: 'open' })
        provider.configure({ windowMs: 1_000, max: 0 })
        mockPipelineInstance.exec.mockRejectedValueOnce(new Error('offline'))
        mockEval.mockRejectedValueOnce(new Error('offline'))
        const check = provider.check('key')
        const consume = provider.consume('key')
        provider.configure({ windowMs: 10_000, max: 10 })
        for (const result of await Promise.all([check, consume])) {
          expect(result).toMatchObject({ allowed: false, remaining: 0, total: 0, retryAfter: 1 })
        }
      } finally {
        log.mockRestore()
      }
    })
    it('consume fails open on explicit opt-in and logs the error when Redis errors', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const { createProvider } = await import('../provider.js')
      const provider = createProvider({ failMode: 'open' })
      provider.configure({ windowMs: 60_000, max: 10 })

      mockEval.mockRejectedValueOnce(new Error('ECONNREFUSED'))

      const result = await provider.consume('login:1.2.3.4')

      // Admitted (availability preferred) — but the degradation is logged loudly.
      expect(result.allowed).toBe(true)
      expect(errorSpy).toHaveBeenCalled()
      errorSpy.mockRestore()
    })

    it('consume fails CLOSED (deny) when failMode is "closed" and logs the error', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const { createProvider } = await import('../provider.js')
      const provider = createProvider({ failMode: 'closed' })
      provider.configure({ windowMs: 60_000, max: 10 })

      mockEval.mockRejectedValueOnce(new Error('ECONNREFUSED'))

      const result = await provider.consume('login:1.2.3.4')

      expect(result.allowed).toBe(false)
      expect(result.remaining).toBe(0)
      expect(result.retryAfter).toBeGreaterThan(0)
      expect(errorSpy).toHaveBeenCalled()
      errorSpy.mockRestore()
    })

    it('consume fails CLOSED on a malformed reply too (not a silent admit)', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const { createProvider } = await import('../provider.js')
      const provider = createProvider({ failMode: 'closed' })
      provider.configure({ windowMs: 60_000, max: 10 })

      mockEval.mockResolvedValueOnce(null)

      const result = await provider.consume('test-key')

      expect(result.allowed).toBe(false)
      expect(errorSpy).toHaveBeenCalled()
      errorSpy.mockRestore()
    })

    it('check fails open on explicit opt-in and logs when the pipeline errors', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const { createProvider } = await import('../provider.js')
      const provider = createProvider({ failMode: 'open' })
      provider.configure({ windowMs: 60_000, max: 10 })

      mockPipelineInstance.exec.mockResolvedValueOnce(null)

      const result = await provider.check('test-key')

      expect(result.allowed).toBe(true)
      expect(result.remaining).toBe(10)
      expect(errorSpy).toHaveBeenCalled()
      errorSpy.mockRestore()
    })

    it('check fails CLOSED (deny) when failMode is "closed" and logs on a per-command error', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const { createProvider } = await import('../provider.js')
      const provider = createProvider({ failMode: 'closed' })
      provider.configure({ windowMs: 60_000, max: 10 })

      mockPipelineInstance.exec.mockResolvedValueOnce([
        [null, 0],
        [new Error('Redis error'), null],
      ])

      const result = await provider.check('test-key')

      expect(result.allowed).toBe(false)
      expect(result.remaining).toBe(0)
      expect(result.retryAfter).toBeGreaterThan(0)
      expect(errorSpy).toHaveBeenCalled()
      errorSpy.mockRestore()
    })

    it('getRemaining honors failMode on a backend error (open=full budget, closed=0)', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const { createProvider } = await import('../provider.js')

      const open = createProvider({ failMode: 'open' })
      open.configure({ windowMs: 60_000, max: 10 })
      mockPipelineInstance.exec.mockResolvedValueOnce(null)
      expect(await open.getRemaining('k')).toBe(10)

      const closed = createProvider({ failMode: 'closed' })
      closed.configure({ windowMs: 60_000, max: 10 })
      mockPipelineInstance.exec.mockResolvedValueOnce(null)
      expect(await closed.getRemaining('k')).toBe(0)

      expect(errorSpy).toHaveBeenCalledTimes(2)
      errorSpy.mockRestore()
    })

    it('resolves failMode from REDIS_RATE_LIMIT_FAIL_MODE env when no option is given', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      process.env.REDIS_RATE_LIMIT_FAIL_MODE = 'open'

      const { createProvider } = await import('../provider.js')
      const provider = createProvider()
      provider.configure({ windowMs: 60_000, max: 10 })

      mockEval.mockRejectedValueOnce(new Error('down'))

      const result = await provider.consume('k')

      expect(result.allowed).toBe(true)
      expect(errorSpy).toHaveBeenCalled()
      errorSpy.mockRestore()
    })
  })

  describe('provider (default export)', () => {
    it('exports a default provider instance via Proxy', async () => {
      const { provider } = await import('../provider.js')

      expect(provider).toBeDefined()
      expect(typeof provider.check).toBe('function')
      expect(typeof provider.consume).toBe('function')
      expect(typeof provider.reset).toBe('function')
      expect(typeof provider.getRemaining).toBe('function')
      expect(typeof provider.configure).toBe('function')
    })
  })
})
