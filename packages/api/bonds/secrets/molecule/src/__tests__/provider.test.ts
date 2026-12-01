import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { createMoleculeSecretsProvider as CreateMoleculeSecretsProviderFn } from '../provider.js'

let createMoleculeSecretsProvider: typeof CreateMoleculeSecretsProviderFn

// Mock fetch globally
const mockFetch = vi.fn()
const { trackBondFailure } = vi.hoisted(() => ({ trackBondFailure: vi.fn() }))
vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure,
}))

const DEFAULT_VAULT_URL = 'https://api.molecule.dev/v1/vault'

describe('@molecule/api-secrets-molecule', () => {
  beforeEach(async () => {
    vi.resetModules()
    vi.stubGlobal('fetch', mockFetch)
    // Per workspace note: resetAllMocks (not clearAllMocks) drains
    // mockResolvedValueOnce queues so leftover Once values can't leak.
    vi.resetAllMocks()

    const providerModule = await import('../provider.js')
    createMoleculeSecretsProvider = providerModule.createMoleculeSecretsProvider

    // Clean up any test env vars
    delete process.env.__TEST_MOLECULE_KEY__
    delete process.env.MOLECULE_VAULT_TOKEN
    delete process.env.MOLECULE_APP_ID
    delete process.env.MOLECULE_VAULT_URL
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    delete process.env.__TEST_MOLECULE_KEY__
    delete process.env.MOLECULE_VAULT_TOKEN
    delete process.env.MOLECULE_APP_ID
    delete process.env.MOLECULE_VAULT_URL
  })

  describe('createMoleculeSecretsProvider', () => {
    it('never serves an older response after denial and recovery, including a delayed body', async () => {
      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      let finishBody!: (body: Record<string, string>) => void
      let readingBody!: () => void
      const bodyStarted = new Promise<void>((resolve) => {
        readingBody = resolve
      })
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => {
          readingBody()
          return new Promise((resolve) => {
            finishBody = resolve
          })
        },
      })
      const pending = provider.get('KEY')
      await bodyStarted
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 403 }))
      await expect(provider.getMany(['KEY', 'OTHER'])).rejects.toThrow('403')
      mockFetch.mockResolvedValueOnce(Response.json({ KEY: 'new' }))
      expect(await provider.get('KEY')).toBe('new')
      finishBody({ KEY: 'stale' })
      await expect(pending).rejects.toThrow('403')
      expect(await provider.get('KEY')).toBe('new')
    })

    it('sets a deadline covering receipt of headers and the secret body', async () => {
      const controller = new AbortController()
      const bodyAborted = vi.fn()
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
      try {
        mockFetch.mockImplementationOnce(async (_url, init: RequestInit) => {
          expect(init.signal).toBe(controller.signal)
          return {
            ok: true,
            json: () =>
              new Promise((_resolve, reject) => {
                init.signal!.addEventListener(
                  'abort',
                  () => {
                    bodyAborted()
                    reject(new Error('private data'))
                  },
                  { once: true },
                )
                controller.abort()
              }),
          }
        })
        const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
        await expect(provider.get('__MISSING_DEADLINE_KEY__')).resolves.toBeUndefined()
        expect(timeout).toHaveBeenCalledWith(10_000)
        expect(bodyAborted).toHaveBeenCalledOnce()
        const event = trackBondFailure.mock.lastCall?.[0]
        expect(event.operation).toBe('get')
        expect(event.error.message).not.toContain('private')
      } finally {
        timeout.mockRestore()
      }
    })

    it('releases the unused bodies from successful mutations', async () => {
      const cancel = vi.fn()
      mockFetch.mockImplementation(() => new Response(new ReadableStream({ cancel })))
      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      await provider.set!('KEY', 'v')
      await provider.delete!('KEY')
      expect(cancel).toHaveBeenCalledTimes(2)
    })
    it('serves own secret keys and treats prototype names as ordinary data', async () => {
      mockFetch.mockResolvedValueOnce(Response.json({ ['__proto__']: 'stored' }))
      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      const values = await provider.getMany(['__proto__', 'constructor', 'toString'])
      expect(Object.hasOwn(values, '__proto__')).toBe(true)
      expect(values['__proto__']).toBe('stored')
      expect(values.constructor).toBeUndefined()
      expect(values.toString).toBeUndefined()
      expect(await provider.get('constructor')).toBeUndefined()
    })

    it('reports every failed vault operation once, including fallbacks and probes, without raw response data', async () => {
      trackBondFailure.mockClear()
      mockFetch.mockImplementation(() =>
        Promise.resolve(new Response('private-reply', { status: 503 })),
      )
      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      await expect(provider.get('constructor')).resolves.toBeUndefined()
      const values = await provider.getMany(['__proto__'])
      expect(Object.hasOwn(values, '__proto__')).toBe(true)
      expect(values['__proto__']).toBeUndefined()
      await provider.syncToEnv!(['MISSING'])
      await expect(provider.isAvailable()).resolves.toBe(false)
      await expect(provider.set!('KEY', 'private-value')).rejects.toThrow('503')
      await expect(provider.delete!('KEY')).rejects.toThrow('503')
      expect(trackBondFailure.mock.calls.map(([event]) => event.operation)).toEqual([
        'get',
        'getMany',
        'syncToEnv',
        'isAvailable',
        'set',
        'delete',
      ])
      for (const [event] of trackBondFailure.mock.calls) {
        expect(event.bond).toBe('secrets-molecule')
        expect(event.error.message).toMatch(/503/)
        expect(event.error.message).not.toContain('private')
      }
      for (const [, init] of mockFetch.mock.calls) expect(init.redirect).toBe('error')
    })

    it('reports malformed secret responses without retaining partial values', async () => {
      trackBondFailure.mockClear()
      mockFetch.mockResolvedValueOnce(Response.json({ A: 'untrusted', B: 123 }))
      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      expect(await provider.getMany(['A', 'B'])).toEqual({ A: undefined, B: undefined })
      expect(trackBondFailure).toHaveBeenCalledOnce()
      mockFetch.mockResolvedValueOnce(Response.json({ A: 'fresh' }))
      expect(await provider.get('A')).toBe('fresh')
    })

    it('should create a provider with name "molecule"', () => {
      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      expect(provider.name).toBe('molecule')
    })

    it('should create a provider with all required methods', () => {
      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      expect(typeof provider.get).toBe('function')
      expect(typeof provider.getMany).toBe('function')
      expect(typeof provider.set).toBe('function')
      expect(typeof provider.delete).toBe('function')
      expect(typeof provider.isAvailable).toBe('function')
      expect(typeof provider.syncToEnv).toBe('function')
    })
  })

  describe('get', () => {
    it('should fetch secrets from the vault and return requested key', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ API_KEY: 'secret-value', OTHER: 'other' }),
      })

      const provider = createMoleculeSecretsProvider({
        token: 'mol.test_token',
        appId: 'app_123',
      })
      const result = await provider.get('API_KEY')

      expect(result).toBe('secret-value')
      expect(mockFetch).toHaveBeenCalledTimes(1)

      // Verify the URL, auth header, and per-app scoping header.
      const [url, options] = mockFetch.mock.calls[0]
      expect(url).toContain(`${DEFAULT_VAULT_URL}/secrets`)
      expect(options.headers.Authorization).toBe('Bearer mol.test_token')
      expect(options.headers['X-Molecule-App-Id']).toBe('app_123')
    })

    it('should return undefined for missing key', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ OTHER_KEY: 'value' }),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      const result = await provider.get('MISSING_KEY')

      expect(result).toBeUndefined()
    })

    it('should use MOLECULE_* env vars when no options provided', async () => {
      process.env.MOLECULE_VAULT_TOKEN = 'mol.env_token'
      process.env.MOLECULE_APP_ID = 'app_env'
      process.env.MOLECULE_VAULT_URL = 'https://vault.example.test/v1'
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ KEY: 'value' }),
      })

      // Re-import to pick up the env vars (token/appId/url are read at create).
      vi.resetModules()
      vi.stubGlobal('fetch', mockFetch)
      const mod = await import('../provider.js')
      const provider = mod.createMoleculeSecretsProvider()
      await provider.get('KEY')

      const [url, options] = mockFetch.mock.calls[0]
      expect(url).toContain('https://vault.example.test/v1/secrets')
      expect(options.headers.Authorization).toBe('Bearer mol.env_token')
      expect(options.headers['X-Molecule-App-Id']).toBe('app_env')
    })

    it('should cache secrets and reuse cache within TTL', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ KEY: 'cached-value' }),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test', cacheTtl: 60000 })

      // First call should fetch.
      await provider.get('KEY')
      expect(mockFetch).toHaveBeenCalledTimes(1)

      // Second call should use cache.
      const result = await provider.get('KEY')
      expect(result).toBe('cached-value')
      expect(mockFetch).toHaveBeenCalledTimes(1) // Still 1 call
    })

    it('should refetch after TTL expires', async () => {
      vi.useFakeTimers()

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ KEY: 'old-value' }),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test', cacheTtl: 1000 })

      await provider.get('KEY')
      expect(mockFetch).toHaveBeenCalledTimes(1)

      // Advance past TTL.
      vi.advanceTimersByTime(1001)

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ KEY: 'new-value' }),
      })

      const result = await provider.get('KEY')
      expect(result).toBe('new-value')
      expect(mockFetch).toHaveBeenCalledTimes(2)

      vi.useRealTimers()
    })

    it('should fall back to process.env when no token is configured', async () => {
      process.env.__TEST_MOLECULE_KEY__ = 'no-token-fallback'

      // Re-import without MOLECULE_VAULT_TOKEN in env.
      vi.resetModules()
      vi.stubGlobal('fetch', mockFetch)
      const mod = await import('../provider.js')
      const provider = mod.createMoleculeSecretsProvider({})

      const result = await provider.get('__TEST_MOLECULE_KEY__')
      expect(result).toBe('no-token-fallback')
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('getMany', () => {
    it.each([401, 403])(
      'clears stale values and stops fallback after HTTP %s until access recovers',
      async (status) => {
        process.env.__TEST_MOLECULE_KEY__ = 'old-environment'
        const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
        mockFetch.mockResolvedValueOnce(Response.json({ __TEST_MOLECULE_KEY__: 'cached' }))
        await provider.get('__TEST_MOLECULE_KEY__')
        mockFetch.mockResolvedValueOnce(new Response(null, { status }))
        await expect(provider.getMany(['__TEST_MOLECULE_KEY__', 'OTHER'])).rejects.toThrow(
          String(status),
        )
        mockFetch.mockRejectedValueOnce(new Error('offline'))
        await expect(provider.get('__TEST_MOLECULE_KEY__')).rejects.toThrow(String(status))
        mockFetch.mockResolvedValueOnce(Response.json({ __TEST_MOLECULE_KEY__: 'authorized' }))
        expect(await provider.get('__TEST_MOLECULE_KEY__')).toBe('authorized')
      },
    )
    it('bounds the cache for both absent and present keys and returns the full requested result', async () => {
      const keys = Array.from({ length: 1025 }, (_, i) => `BATCH_${i}`)
      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      mockFetch.mockResolvedValueOnce(Response.json({ BATCH_0: 'first', BATCH_1024: 'last' }))
      const values = await provider.getMany(keys)
      expect(Object.keys(values)).toHaveLength(keys.length)
      expect(values.BATCH_0).toBe('first')
      expect(await provider.get('BATCH_1024')).toBe('last')
      mockFetch.mockResolvedValueOnce(Response.json({ BATCH_0: 'renewed' }))
      expect(await provider.get('BATCH_0')).toBe('renewed')
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('uses the environment for uncached keys alongside stale cached values', async () => {
      const provider = createMoleculeSecretsProvider({ token: 'mol.test', cacheTtl: 0 })
      process.env.__TEST_MOLECULE_KEY__ = 'fallback'
      mockFetch.mockResolvedValueOnce(Response.json({ CACHED: 'stale' }))
      await provider.get('CACHED')
      mockFetch.mockRejectedValueOnce(new Error('network unavailable'))
      expect(await provider.getMany(['CACHED', '__TEST_MOLECULE_KEY__'])).toEqual({
        CACHED: 'stale',
        __TEST_MOLECULE_KEY__: 'fallback',
      })
    })

    it('avoids a full-vault fetch when there are no requested keys', async () => {
      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      expect(await provider.getMany([])).toEqual({})
      await provider.syncToEnv!([])
      expect(mockFetch).not.toHaveBeenCalled()
    })
    it('should return requested keys from the vault and pass them via ?keys=', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            KEY_A: 'val-a',
            KEY_B: 'val-b',
            KEY_C: 'val-c',
          }),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      const result = await provider.getMany(['KEY_A', 'KEY_C'])

      expect(result).toEqual({
        KEY_A: 'val-a',
        KEY_C: 'val-c',
      })

      const [url] = mockFetch.mock.calls[0]
      expect(url).toContain('keys=KEY_A%2CKEY_C')
    })

    it('should return undefined for missing keys', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ KEY_A: 'val-a' }),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      const result = await provider.getMany(['KEY_A', 'MISSING'])

      expect(result.KEY_A).toBe('val-a')
      expect(result.MISSING).toBeUndefined()
    })

    it('should fall back to process.env on fetch failure with no cache', async () => {
      process.env.__TEST_MOLECULE_KEY__ = 'env-fallback'
      mockFetch.mockRejectedValueOnce(new Error('Network error'))

      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      const result = await provider.getMany(['__TEST_MOLECULE_KEY__', 'MISSING'])

      expect(result.__TEST_MOLECULE_KEY__).toBe('env-fallback')
      expect(result.MISSING).toBeUndefined()
    })
  })

  // Regression guard: a keyed getMany() must NOT poison unrequested keys.
  // Before the per-key cache fix, getMany(['A','B']) stored its {A,B} subset as
  // the whole cache, so a later get('C') read the fresh subset, found no 'C',
  // and returned undefined WITHOUT ever hitting the vault.
  describe('per-key cache isolation (getMany must not poison unrequested keys)', () => {
    it('get(C) after getMany([A,B]) still fetches C — returns its real value, not undefined', async () => {
      // 1st call: keyed getMany → the vault returns ONLY the requested subset.
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ KEY_A: 'val-a', KEY_B: 'val-b' }),
      })
      // 2nd call: get('KEY_C') → keyed request for C → vault returns C.
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ KEY_C: 'val-c' }),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test', cacheTtl: 60000 })

      const many = await provider.getMany(['KEY_A', 'KEY_B'])
      expect(many).toEqual({ KEY_A: 'val-a', KEY_B: 'val-b' })
      expect(mockFetch).toHaveBeenCalledTimes(1)

      // The bug: this used to return undefined off the poisoned cache with NO
      // second fetch. It must now reach the vault and return C's real value.
      const c = await provider.get('KEY_C')
      expect(c).toBe('val-c')
      expect(mockFetch).toHaveBeenCalledTimes(2)

      // A and B remain cached from the first fetch — not re-hit within TTL.
      expect(await provider.get('KEY_A')).toBe('val-a')
      expect(await provider.get('KEY_B')).toBe('val-b')
      // And C is now cached too — still only 2 fetches total.
      expect(await provider.get('KEY_C')).toBe('val-c')
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('getMany([A,C]) after getMany([A,B]) fetches only the missing C, keeps A/B cached', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ KEY_A: 'val-a', KEY_B: 'val-b' }),
      })
      mockFetch.mockResolvedValueOnce({
        ok: true,
        // Keyed getMany(['KEY_A','KEY_C']) — vault echoes the requested subset.
        json: () => Promise.resolve({ KEY_A: 'val-a', KEY_C: 'val-c' }),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test', cacheTtl: 60000 })

      await provider.getMany(['KEY_A', 'KEY_B'])
      expect(mockFetch).toHaveBeenCalledTimes(1)

      // KEY_C is absent from the cache → this getMany must refetch (KEY_A is
      // fresh but one missing key forces the call).
      const second = await provider.getMany(['KEY_A', 'KEY_C'])
      expect(second).toEqual({ KEY_A: 'val-a', KEY_C: 'val-c' })
      expect(mockFetch).toHaveBeenCalledTimes(2)

      // KEY_B — never re-requested — is still cached from the first fetch.
      expect(await provider.get('KEY_B')).toBe('val-b')
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('preserves per-key TTL for getMany-populated keys (expiry still refetches)', async () => {
      vi.useFakeTimers()

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ KEY_A: 'old-a', KEY_B: 'old-b' }),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test', cacheTtl: 1000 })

      await provider.getMany(['KEY_A', 'KEY_B'])
      expect(mockFetch).toHaveBeenCalledTimes(1)

      // Within TTL: served from the per-key cache, no refetch.
      expect(await provider.get('KEY_A')).toBe('old-a')
      expect(mockFetch).toHaveBeenCalledTimes(1)

      // Past TTL: the stale entry forces a refetch.
      vi.advanceTimersByTime(1001)
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ KEY_A: 'new-a' }),
      })
      expect(await provider.get('KEY_A')).toBe('new-a')
      expect(mockFetch).toHaveBeenCalledTimes(2)

      vi.useRealTimers()
    })

    it('caches a requested-but-absent key as known-absent (no refetch within TTL)', async () => {
      // getMany asks for MISSING; the vault does not return it. That is an
      // authoritative "known-absent" for a REQUESTED key, so a later get of the
      // SAME key stays cached — while an UNrequested key would still fetch.
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ KEY_A: 'val-a' }),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test', cacheTtl: 60000 })

      const many = await provider.getMany(['KEY_A', 'MISSING'])
      expect(many).toEqual({ KEY_A: 'val-a', MISSING: undefined })
      expect(mockFetch).toHaveBeenCalledTimes(1)

      // MISSING was fetched (requested) and known-absent → cached, no refetch.
      expect(await provider.get('MISSING')).toBeUndefined()
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })
  })

  describe('stale-while-error', () => {
    it('should serve last-good cache on fetch failure (default staleWhileError)', async () => {
      vi.useFakeTimers()

      // Prime the cache with a good fetch.
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ KEY: 'good-value' }),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test', cacheTtl: 1000 })
      expect(await provider.get('KEY')).toBe('good-value')

      // Expire the cache, then fail the refetch.
      vi.advanceTimersByTime(1001)
      mockFetch.mockRejectedValueOnce(new Error('Vault down'))

      // Should serve the stale cached value, NOT process.env.
      const result = await provider.get('KEY')
      expect(result).toBe('good-value')
      expect(mockFetch).toHaveBeenCalledTimes(2)

      vi.useRealTimers()
    })

    it('should fall back to process.env only when cache is empty', async () => {
      process.env.__TEST_MOLECULE_KEY__ = 'env-only-value'
      mockFetch.mockRejectedValueOnce(new Error('Vault down'))

      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      const result = await provider.get('__TEST_MOLECULE_KEY__')

      expect(result).toBe('env-only-value')
    })

    it('should NOT serve stale cache when staleWhileError is false', async () => {
      vi.useFakeTimers()

      process.env.KEY = 'env-fallback'
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ KEY: 'good-value' }),
      })

      const provider = createMoleculeSecretsProvider({
        token: 'mol.test',
        cacheTtl: 1000,
        staleWhileError: false,
      })
      expect(await provider.get('KEY')).toBe('good-value')

      vi.advanceTimersByTime(1001)
      mockFetch.mockRejectedValueOnce(new Error('Vault down'))

      // With staleWhileError off, a failed refetch falls straight to process.env.
      const result = await provider.get('KEY')
      expect(result).toBe('env-fallback')

      vi.useRealTimers()
      delete process.env.KEY
    })
  })

  describe('set', () => {
    it.each(['', '.', '..'])(
      'rejects a non-key path segment %j before sending credentials',
      async (key) => {
        const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
        await expect(provider.set!(key, 'value')).rejects.toThrow('Invalid vault secret key')
        await expect(provider.delete!(key)).rejects.toThrow('Invalid vault secret key')
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('keeps a completed write from being overwritten by an older in-flight read', async () => {
      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      let finishRead!: (value: Response) => void
      mockFetch.mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          finishRead = resolve
        }),
      )
      const pending = provider.get('KEY')
      mockFetch.mockResolvedValueOnce(new Response())
      await provider.set!('KEY', 'new')
      finishRead(Response.json({ KEY: 'old' }))
      await pending
      mockFetch.mockResolvedValueOnce(Response.json({ KEY: 'new' }))
      expect(await provider.get('KEY')).toBe('new')
    })
    it('should PUT secret to the vault at /secrets/:key', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({}),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test', appId: 'app_123' })
      await provider.set!('NEW_KEY', 'new-value')

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const [url, options] = mockFetch.mock.calls[0]
      expect(url).toBe(`${DEFAULT_VAULT_URL}/secrets/NEW_KEY`)
      expect(options.method).toBe('PUT')
      expect(options.headers.Authorization).toBe('Bearer mol.test')
      expect(options.headers['X-Molecule-App-Id']).toBe('app_123')

      const body = JSON.parse(options.body)
      expect(body).toEqual({ value: 'new-value' })
    })

    it('should throw when the vault returns an error', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: () => Promise.resolve('Bad request'),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      await expect(provider.set!('KEY', 'value')).rejects.toThrow('Molecule vault error: 400')
    })

    it('should throw when no token is configured', async () => {
      vi.resetModules()
      vi.stubGlobal('fetch', mockFetch)
      const mod = await import('../provider.js')
      const provider = mod.createMoleculeSecretsProvider({})

      await expect(provider.set!('KEY', 'value')).rejects.toThrow(
        'Molecule vault token not configured',
      )
    })

    it('should invalidate cache after set', async () => {
      // First, populate the cache.
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ KEY: 'old-value' }),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      await provider.get('KEY')
      expect(mockFetch).toHaveBeenCalledTimes(1)

      // Now set a value (invalidates cache).
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({}),
      })
      await provider.set!('KEY', 'new-value')

      // Next get should fetch again (cache invalidated).
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ KEY: 'new-value' }),
      })
      const result = await provider.get('KEY')
      expect(result).toBe('new-value')
      expect(mockFetch).toHaveBeenCalledTimes(3) // initial fetch + set + re-fetch
    })
  })

  describe('delete', () => {
    it('should DELETE the key at /secrets/:key and invalidate cache', async () => {
      // Populate cache first.
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ TO_DELETE: 'value' }),
      })
      const provider = createMoleculeSecretsProvider({ token: 'mol.test', appId: 'app_123' })
      await provider.get('TO_DELETE')
      expect(mockFetch).toHaveBeenCalledTimes(1)

      // Delete.
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({}),
      })
      await provider.delete!('TO_DELETE')

      const [url, options] = mockFetch.mock.calls[1]
      expect(url).toBe(`${DEFAULT_VAULT_URL}/secrets/TO_DELETE`)
      expect(options.method).toBe('DELETE')
      expect(options.headers.Authorization).toBe('Bearer mol.test')
      expect(options.headers['X-Molecule-App-Id']).toBe('app_123')

      // Cache invalidated → next get refetches.
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({}),
      })
      await provider.get('TO_DELETE')
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })

    it('should throw when no token is configured', async () => {
      vi.resetModules()
      vi.stubGlobal('fetch', mockFetch)
      const mod = await import('../provider.js')
      const provider = mod.createMoleculeSecretsProvider({})

      await expect(provider.delete!('KEY')).rejects.toThrow('Molecule vault token not configured')
    })
  })

  describe('isAvailable', () => {
    it('should return false when no token is configured', async () => {
      vi.resetModules()
      vi.stubGlobal('fetch', mockFetch)
      const mod = await import('../provider.js')
      const provider = mod.createMoleculeSecretsProvider({})

      expect(await provider.isAvailable()).toBe(false)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('should return true when the vault call succeeds', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({}),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      expect(await provider.isAvailable()).toBe(true)
    })

    it('should return false when the vault call fails', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network error'))

      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      expect(await provider.isAvailable()).toBe(false)
    })

    it('should return false when the vault returns non-200', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 401,
        text: () => Promise.resolve('Unauthorized'),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      expect(await provider.isAvailable()).toBe(false)
    })
  })

  describe('syncToEnv', () => {
    it('should sync only requested keys present in the response', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            __TEST_MOLECULE_KEY__: 'synced-value',
            OTHER: 'other-value',
          }),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      await provider.syncToEnv!(['__TEST_MOLECULE_KEY__'])

      expect(process.env.__TEST_MOLECULE_KEY__).toBe('synced-value')
      // Should not sync keys not in the requested list.
      expect(process.env.OTHER).toBeUndefined()
    })

    it('should skip undefined values during sync', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ KEY_A: 'value-a' }),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      await provider.syncToEnv!(['KEY_A', 'MISSING_KEY'])

      expect(process.env.KEY_A).toBe('value-a')
      expect(process.env.MISSING_KEY).toBeUndefined()

      delete process.env.KEY_A
    })

    it('should warn but not throw when fetch fails with no cache', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      mockFetch.mockRejectedValueOnce(new Error('Sync failed'))

      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })

      // Should not throw.
      await provider.syncToEnv!(['KEY'])

      expect(warnSpy).toHaveBeenCalled()

      warnSpy.mockRestore()
    })

    // Broker seam: a `*_BASE_URL` gateway pointer must be synced verbatim so
    // brokering stays a pure vault-value decision (no provider rewriting).
    it('should sync a *_BASE_URL gateway pointer to env verbatim (broker seam)', async () => {
      const brokerUrl = 'https://api.molecule.dev/v1/ai'
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            ANTHROPIC_BASE_URL: brokerUrl,
            ANTHROPIC_API_KEY: 'broker-scoped-token',
          }),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      await provider.syncToEnv!(['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY'])

      expect(process.env.ANTHROPIC_BASE_URL).toBe(brokerUrl)
      expect(process.env.ANTHROPIC_API_KEY).toBe('broker-scoped-token')

      delete process.env.ANTHROPIC_BASE_URL
      delete process.env.ANTHROPIC_API_KEY
    })
  })

  describe('error-body privacy', () => {
    it('keeps a huge vault error body out of a set() error message', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 500,
        text: () => Promise.resolve('E'.repeat(5000)),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      const error = (await provider.set!('KEY', 'value').catch((e: unknown) => e)) as Error

      expect(error.message).toContain('500')
      expect(error.message).not.toContain('EE')
      expect(error.message.length).toBeLessThan(300)
    })

    it('keeps short upstream messages private as well', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: () => Promise.resolve('Bad request'),
      })

      const provider = createMoleculeSecretsProvider({ token: 'mol.test' })
      const error = (await provider.set!('KEY', 'value').catch((e: unknown) => e)) as Error

      expect(error.message).toContain('400')
      expect(error.message).not.toContain('Bad request')
    })

    it('reports the HTTP status without logging the body when serving stale values', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      vi.useFakeTimers()

      // Prime the cache with a good fetch.
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ KEY: 'good-value' }),
      })
      const provider = createMoleculeSecretsProvider({ token: 'mol.test', cacheTtl: 1000 })
      expect(await provider.get('KEY')).toBe('good-value')

      // Expire the cache, then fail the refetch with a huge error body.
      vi.advanceTimersByTime(1001)
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 503,
        text: () => Promise.resolve('F'.repeat(2000)),
      })
      await provider.get('KEY')

      const warnText = warnSpy.mock.calls.flat().map(String).join(' ')
      expect(warnText).toContain('503')
      expect(warnText).not.toContain('FF')
      expect(trackBondFailure).toHaveBeenCalledWith(expect.objectContaining({ operation: 'get' }))

      vi.useRealTimers()
      warnSpy.mockRestore()
    })
  })

  describe('default provider export', () => {
    it('should export a default provider instance', async () => {
      const { provider } = await import('../provider.js')
      expect(provider).toBeDefined()
      expect(provider.name).toBe('molecule')
      expect(typeof provider.get).toBe('function')
      expect(typeof provider.getMany).toBe('function')
      expect(typeof provider.set).toBe('function')
      expect(typeof provider.delete).toBe('function')
      expect(typeof provider.isAvailable).toBe('function')
      expect(typeof provider.syncToEnv).toBe('function')
    })
  })

  describe('index exports', () => {
    it('should export createMoleculeSecretsProvider and provider', async () => {
      const indexModule = await import('../index.js')
      expect(indexModule.createMoleculeSecretsProvider).toBeDefined()
      expect(indexModule.provider).toBeDefined()
    })

    it('should not re-export from @molecule/api-secrets', async () => {
      const indexModule = (await import('../index.js')) as Record<string, unknown>
      // Core interface should be imported from @molecule/api-secrets directly.
      expect(indexModule.setProvider).toBeUndefined()
      expect(indexModule.getProvider).toBeUndefined()
      expect(indexModule.hasProvider).toBeUndefined()
    })

    it('registers its secret definitions at import time', async () => {
      await import('../index.js')
      const { getSecretDefinition } = await import('@molecule/api-secrets')
      expect(getSecretDefinition('MOLECULE_VAULT_TOKEN')).toBeDefined()
    })
  })
})
