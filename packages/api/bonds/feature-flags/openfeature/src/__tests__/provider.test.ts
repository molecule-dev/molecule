/**
 * Tests for the OpenFeature (OFREP) feature flags provider.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'
import type { FeatureFlagProvider } from '@molecule/api-feature-flags'

import { createProvider, OpenFeatureUnsupportedOperationError, provider } from '../provider.js'
import { OpenFeatureApiError } from '../transport.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()
const mockTrack = vi.mocked(trackBondFailure)

const BASE = 'https://flags.example.com'
const BOND = 'feature-flags-openfeature'

/**
 * Builds a JSON `Response` the way an OFREP backend answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @param headers - Extra response headers.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })

/**
 * Reads one request the client made.
 * @param index - Which fetch call.
 * @returns Its URL, init, headers and parsed JSON body.
 */
const requestAt = (index = 0) => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init] = call
  return {
    url: String(input),
    init,
    headers: new Headers(init?.headers),
    body: JSON.parse(String(init?.body)) as Record<string, unknown>,
  }
}

/**
 * Resolves with what a promise rejects with.
 * @param promise - The promise expected to reject.
 * @returns The rejection.
 */
const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the promise to reject')
}

describe('OpenFeature (OFREP) feature flags provider', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.OPENFEATURE_BASE_URL = BASE
    delete process.env.OPENFEATURE_API_KEY
    delete process.env.OPENFEATURE_AUTH_SCHEME
    delete process.env.OFREP_BASE_URL
    delete process.env.OFREP_API_KEY
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('isEnabled', () => {
    it('POSTs the context to the single-flag endpoint and returns true for a true value', async () => {
      process.env.OPENFEATURE_API_KEY = 'secret-key'
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          key: 'new-dashboard',
          value: true,
          reason: 'TARGETING_MATCH',
          variant: 'on',
        }),
      )

      const enabled = await createProvider().isEnabled('new-dashboard', {
        userId: 'user-1',
        attributes: { plan: 'pro', seats: 3 },
      })

      expect(enabled).toBe(true)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      const { url, init, headers, body } = requestAt()
      expect(url).toBe(`${BASE}/ofrep/v1/evaluate/flags/new-dashboard`)
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('manual')
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      expect(headers.get('authorization')).toBe('Bearer secret-key')
      expect(headers.get('x-api-key')).toBeNull()
      expect(headers.get('content-type')).toBe('application/json')
      expect(headers.get('accept')).toBe('application/json')
      expect(headers.get('if-none-match')).toBeNull()
      expect(body).toEqual({ context: { targetingKey: 'user-1', plan: 'pro', seats: 3 } })
      expect(mockTrack).not.toHaveBeenCalled()
    })

    it('sends no auth header when no API key is configured', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { key: 'f', value: true }))

      await createProvider().isEnabled('f')

      const { headers } = requestAt()
      expect(headers.get('authorization')).toBeNull()
      expect(headers.get('x-api-key')).toBeNull()
    })

    it('sends an empty context when none is given', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { key: 'f', value: true }))

      await createProvider().isEnabled('f')

      expect(requestAt().body).toEqual({ context: {} })
    })

    it('lets userId win over a targetingKey attribute, and keeps the attribute without a userId', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(200, { key: 'f', value: true }))
      const flags = createProvider()

      await flags.isEnabled('f', { userId: 'user-1', attributes: { targetingKey: 'other' } })
      await flags.isEnabled('f', { attributes: { targetingKey: 'device-9' } })
      await flags.isEnabled('f', { userId: '', attributes: { country: 'CA' } })

      expect(requestAt(0).body).toEqual({ context: { targetingKey: 'user-1' } })
      expect(requestAt(1).body).toEqual({ context: { targetingKey: 'device-9' } })
      expect(requestAt(2).body).toEqual({ context: { country: 'CA' } })
    })

    it('URL-encodes the flag key', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { key: 'team/new ui', value: true }))

      await createProvider().isEnabled('team/new ui')

      expect(requestAt().url).toBe(`${BASE}/ofrep/v1/evaluate/flags/team%2Fnew%20ui`)
    })

    it('returns false for a false value', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { key: 'f', value: false, reason: 'DISABLED' }),
      )

      expect(await createProvider().isEnabled('f')).toBe(false)
    })

    it.each([
      ['a string', 'on'],
      ['the string "true"', 'true'],
      ['a number', 1],
      ['an object', { enabled: true }],
      ['null', null],
    ])('returns false for a non-boolean value (%s)', async (_label, value) => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { key: 'f', value, reason: 'STATIC' }))

      expect(await createProvider().isEnabled('f')).toBe(false)
    })

    it('returns false when the backend defers to the code default (no value)', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { key: 'f', reason: 'UNKNOWN' }))

      expect(await createProvider().isEnabled('f')).toBe(false)
    })

    it('returns false for a 200 that carries an errorCode', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { key: 'f', value: true, errorCode: 'GENERAL' }),
      )

      expect(await createProvider().isEnabled('f')).toBe(false)
    })

    it('returns false for an unknown flag (404 FLAG_NOT_FOUND) without reporting a failure', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(404, {
          key: 'does-not-exist',
          errorCode: 'FLAG_NOT_FOUND',
          errorDetails: "Flag 'does-not-exist' was not found",
        }),
      )

      expect(await createProvider().isEnabled('does-not-exist', { userId: 'user-1' })).toBe(false)
      expect(mockTrack).not.toHaveBeenCalled()
    })

    it('returns false for an empty flag key without contacting the backend', async () => {
      expect(await createProvider().isEnabled('')).toBe(false)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('evaluateForUser', () => {
    it('POSTs the user as targetingKey to the bulk endpoint and maps every flag', async () => {
      process.env.OPENFEATURE_API_KEY = 'secret-key'
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          flags: [
            { key: 'flag-on', value: true, reason: 'TARGETING_MATCH', variant: 'enabled' },
            { key: 'flag-off', value: false, reason: 'DISABLED' },
            { key: 'theme-color', value: 'blue', reason: 'STATIC', variant: 'default' },
            { key: 'code-default', reason: 'UNKNOWN' },
            { key: 'broken', errorCode: 'TARGETING_KEY_MISSING', errorDetails: 'no key' },
            { value: true },
            'not-an-object',
          ],
          metadata: { version: 'v12' },
        }),
      )

      const result = await createProvider().evaluateForUser('user-1')

      expect(result).toEqual({
        'flag-on': true,
        'flag-off': false,
        'theme-color': false,
        'code-default': false,
        broken: false,
      })
      const { url, init, headers, body } = requestAt()
      expect(url).toBe(`${BASE}/ofrep/v1/evaluate/flags`)
      expect(init?.method).toBe('POST')
      expect(headers.get('authorization')).toBe('Bearer secret-key')
      expect(headers.get('content-type')).toBe('application/json')
      expect(body).toEqual({ context: { targetingKey: 'user-1' } })
    })

    it('answers exactly the requested flags, reporting one the backend did not return as off', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          flags: [
            { key: 'flag-a', value: true },
            { key: 'flag-b', value: true },
          ],
        }),
      )

      const result = await createProvider().evaluateForUser('user-1', ['flag-b', 'missing'])

      expect(result).toEqual({ 'flag-b': true, missing: false })
      expect(Object.keys(result)).toEqual(['flag-b', 'missing'])
    })

    it('evaluates every flag when the requested list is empty', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { flags: [{ key: 'flag-a', value: true }] }),
      )

      expect(await createProvider().evaluateForUser('user-1', [])).toEqual({ 'flag-a': true })
    })

    it('returns an empty record when the backend has no flags', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { flags: [] }))

      expect(await createProvider().evaluateForUser('user-1')).toEqual({})
    })

    it('keeps a flag named __proto__ as an ordinary entry', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { flags: [{ key: '__proto__', value: true }] }),
      )

      const result = await createProvider().evaluateForUser('user-1')

      expect(Object.entries(result)).toEqual([['__proto__', true]])
    })

    it('throws the vendor error when the bulk evaluation fails', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(400, { errorCode: 'INVALID_CONTEXT', errorDetails: 'bad context' }),
      )

      const caught = await rejectionOf(createProvider().evaluateForUser('user-1'))

      expect(caught).toBeInstanceOf(OpenFeatureApiError)
      expect(mockTrack).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'evaluateFlags',
        error: { name: 'OpenFeatureHttp400' },
        detail: 'INVALID_CONTEXT',
      })
    })
  })

  describe('flag definitions (not part of OFREP)', () => {
    const calls: [string, (flags: FeatureFlagProvider) => Promise<unknown>][] = [
      ['getFlag', (flags) => flags.getFlag('new-dashboard')],
      ['setFlag', (flags) => flags.setFlag({ name: 'new-dashboard', enabled: true })],
      ['getAllFlags', (flags) => flags.getAllFlags()],
      ['deleteFlag', (flags) => flags.deleteFlag('new-dashboard')],
    ]

    it.each(calls)(
      '%s rejects with a named error and never calls the backend',
      async (name, call) => {
        const caught = await rejectionOf(call(createProvider()))

        expect(caught).toBeInstanceOf(OpenFeatureUnsupportedOperationError)
        if (!(caught instanceof OpenFeatureUnsupportedOperationError))
          throw new Error('unreachable')
        expect(caught.name).toBe('OpenFeatureUnsupportedOperationError')
        expect(caught.operation).toBe(name)
        expect(caught.message).toContain(`cannot ${name}()`)
        expect(caught.message).toContain('isEnabled() or evaluateForUser()')
        expect(mockFetch).not.toHaveBeenCalled()
        expect(mockTrack).toHaveBeenCalledExactlyOnceWith({
          bond: BOND,
          operation: name,
          error: { name: 'OpenFeatureUnsupportedOperationError' },
        })
      },
    )
  })

  describe('provider export', () => {
    it('exports a lazy provider with the full FeatureFlagProvider shape', () => {
      expect(provider).toBeDefined()
      expect(typeof provider.isEnabled).toBe('function')
      expect(typeof provider.getFlag).toBe('function')
      expect(typeof provider.setFlag).toBe('function')
      expect(typeof provider.getAllFlags).toBe('function')
      expect(typeof provider.deleteFlag).toBe('function')
      expect(typeof provider.evaluateForUser).toBe('function')
    })

    it('does not read the environment or call fetch until a flag is evaluated', () => {
      delete process.env.OPENFEATURE_BASE_URL

      expect(() => createProvider()).not.toThrow()
      expect(typeof provider.isEnabled).toBe('function')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('evaluates through the default provider with the environment of the call', async () => {
      process.env.OPENFEATURE_BASE_URL = 'https://late.example.com'
      process.env.OPENFEATURE_API_KEY = 'late-key'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { key: 'f', value: true }))

      expect(await provider.isEnabled('f', { userId: 'user-1' })).toBe(true)

      const { url, headers } = requestAt()
      expect(url).toBe('https://late.example.com/ofrep/v1/evaluate/flags/f')
      expect(headers.get('authorization')).toBe('Bearer late-key')
    })

    it('keeps a method assigned on the default provider (the set trap reaches the real instance)', async () => {
      const original = provider.isEnabled
      const replacement: FeatureFlagProvider['isEnabled'] = async () => true
      try {
        provider.isEnabled = replacement

        expect(provider.isEnabled).toBe(replacement)
        expect(await provider.isEnabled('anything')).toBe(true)
        expect(mockFetch).not.toHaveBeenCalled()
      } finally {
        provider.isEnabled = original
      }
      expect(provider.isEnabled).toBe(original)
    })
  })

  describe('index exports', () => {
    it('exports the provider, the client, the errors, the constants and the secret definitions', async () => {
      const exports = await import('../index.js')

      expect(exports.provider).toBeDefined()
      expect(typeof exports.createProvider).toBe('function')
      expect(typeof exports.createClient).toBe('function')
      expect(exports.OpenFeatureApiError).toBeDefined()
      expect(exports.OpenFeatureConfigError).toBeDefined()
      expect(exports.OpenFeatureUnsupportedOperationError).toBeDefined()
      expect(exports.OFREP_EVALUATE_FLAGS_PATH).toBe('/ofrep/v1/evaluate/flags')
      expect(exports.OPENFEATURE_DEFAULT_TIMEOUT_MS).toBe(10_000)
      expect(exports.OPENFEATURE_DEFAULT_CACHE_SIZE).toBe(1_000)
      expect(exports.OPENFEATURE_MAX_RETRY_AFTER_MS).toBe(300_000)
      expect(exports.featureFlagsOpenfeatureSecretDefinitions.map((d) => d.key)).toEqual([
        'OPENFEATURE_BASE_URL',
        'OPENFEATURE_API_KEY',
        'OPENFEATURE_AUTH_SCHEME',
      ])
    })

    it('registers its secrets in the @molecule/api-secrets registry', async () => {
      await import('../index.js')
      const { getSecretDefinition } = await import('@molecule/api-secrets')

      expect(getSecretDefinition('OPENFEATURE_BASE_URL')?.required).toBe(true)
      expect(getSecretDefinition('OPENFEATURE_API_KEY')?.required).toBe(false)
      expect(getSecretDefinition('OPENFEATURE_AUTH_SCHEME')?.required).toBe(false)
      for (const key of [
        'OPENFEATURE_BASE_URL',
        'OPENFEATURE_API_KEY',
        'OPENFEATURE_AUTH_SCHEME',
      ]) {
        const definition = getSecretDefinition(key)
        expect(definition?.description).toMatch(/^OpenFeature OFREP [a-zA-Z ]+ — \S/)
        expect(definition?.helpUrl).toBe(
          'https://openfeature.dev/docs/reference/other-technologies/ofrep/',
        )
        expect(definition?.example).toBeTruthy()
      }
    })
  })
})
