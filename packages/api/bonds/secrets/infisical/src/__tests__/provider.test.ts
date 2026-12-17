import { inspect } from 'node:util'

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'

import { getSecretDefinition } from '@molecule/api-secrets'

import { INFISICAL_DEFAULT_BASE_URL } from '../constants.js'
import { InfisicalApiError } from '../errors.js'
import { createInfisicalProvider, provider as defaultProvider } from '../provider.js'

interface TrackedFailure {
  bond: string
  operation: string
  error?: { name?: string; message?: string }
  detail?: string
}

const mockFetch = vi.fn<typeof fetch>()
const { trackBondFailure } = vi.hoisted(() => ({
  trackBondFailure: vi.fn<(event: TrackedFailure) => void>(),
}))
vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure,
}))

const BASE = 'https://app.infisical.com/api'
const TOKEN = 'st.token-123'

const ENV_KEYS = [
  'INFISICAL_PROJECT_ID',
  'INFISICAL_ENVIRONMENT',
  'INFISICAL_CLIENT_ID',
  'INFISICAL_CLIENT_SECRET',
  'INFISICAL_TOKEN',
  'INFISICAL_BASE_URL',
  'INFISICAL_FALLBACK_TO_ENV',
  '__TEST_INFISICAL_KEY__',
  '__TEST_INFISICAL_OTHER__',
] as const

const originalEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))

/** Restores the environment variables this file touches. */
function restoreEnv(): void {
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

/** Configures Universal Auth (and removes the direct token). */
function useUniversalAuth(): void {
  delete process.env.INFISICAL_TOKEN
  process.env.INFISICAL_CLIENT_ID = 'client-id'
  process.env.INFISICAL_CLIENT_SECRET = 'client-secret'
}

/** A Universal Auth login reply. */
function loginReply(accessToken = 'access-1', expiresIn = 7200): Response {
  return Response.json({ accessToken, expiresIn, accessTokenMaxTTL: 2592000, tokenType: 'Bearer' })
}

/** One raw secret entry as Infisical returns it. */
function entry(
  secretKey: string,
  secretValue: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { id: `id-${secretKey}`, type: 'shared', secretKey, secretValue, ...extra }
}

/** A secret-list reply. */
function listReply(
  secrets: Record<string, string>,
  imports: Array<Record<string, unknown>> = [],
): Response {
  return Response.json({
    secrets: Object.entries(secrets).map(([key, value]) => entry(key, value)),
    imports,
  })
}

/** An Infisical JSON error reply. */
function errorReply(status: number, error = 'Error', message = 'Request failed'): Response {
  return Response.json({ reqId: 'req-1', statusCode: status, message, error }, { status })
}

/** The fetch call at `index`, decoded. */
function fetchCall(index: number): {
  url: URL
  method: string
  headers: Record<string, string>
  body: unknown
  init: RequestInit
} {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init = {}] = call
  return {
    url: new URL(String(input)),
    method: init.method ?? 'GET',
    headers: (init.headers ?? {}) as Record<string, string>,
    body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    init,
  }
}

/** The tracked `bond.failure` events, in order. */
function trackedEvents(): TrackedFailure[] {
  return trackBondFailure.mock.calls.map(([event]) => event)
}

/** Captures a rejection so its properties can be inspected. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the promise to reject')
}

describe('@molecule/api-secrets-infisical', () => {
  let consoleError: MockInstance<typeof console.error>
  let consoleWarn: MockInstance<typeof console.warn>

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    for (const key of ENV_KEYS) delete process.env[key]
    process.env.INFISICAL_PROJECT_ID = 'proj-123'
    process.env.INFISICAL_ENVIRONMENT = 'prod'
    process.env.INFISICAL_TOKEN = TOKEN
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    restoreEnv()
  })

  describe('exports', () => {
    it('creates a provider named "infisical" with the full SecretsProvider surface', () => {
      for (const candidate of [createInfisicalProvider(), defaultProvider]) {
        expect(candidate.name).toBe('infisical')
        expect(typeof candidate.get).toBe('function')
        expect(typeof candidate.getMany).toBe('function')
        expect(typeof candidate.set).toBe('function')
        expect(typeof candidate.delete).toBe('function')
        expect(typeof candidate.isAvailable).toBe('function')
        expect(typeof candidate.syncToEnv).toBe('function')
      }
    })

    it('exports the provider, error, base URL and secret definitions from the barrel', async () => {
      const index = (await import('../index.js')) as Record<string, unknown>
      expect(index.createInfisicalProvider).toBe(createInfisicalProvider)
      expect(index.provider).toBe(defaultProvider)
      expect(index.InfisicalApiError).toBe(InfisicalApiError)
      expect(index.INFISICAL_DEFAULT_BASE_URL).toBe('https://app.infisical.com/api')
      expect(Array.isArray(index.secretsInfisicalSecretDefinitions)).toBe(true)
      // The core interface comes from @molecule/api-secrets, never from the bond.
      expect(index.setProvider).toBeUndefined()
      expect(index.getProvider).toBeUndefined()
      expect(index.hasProvider).toBeUndefined()
    })

    it('registers every secret definition at import time', () => {
      for (const key of ENV_KEYS.slice(0, 6)) {
        expect(getSecretDefinition(key)).toMatchObject({ key })
      }
      expect(getSecretDefinition('INFISICAL_PROJECT_ID')?.required).toBe(true)
      expect(getSecretDefinition('INFISICAL_ENVIRONMENT')?.required).toBe(true)
      expect(getSecretDefinition('INFISICAL_TOKEN')?.required).toBe(false)
      expect(getSecretDefinition('INFISICAL_BASE_URL')?.default).toBe(INFISICAL_DEFAULT_BASE_URL)
    })

    it('reads configuration lazily, so env set after import is used', async () => {
      delete process.env.INFISICAL_PROJECT_ID
      const created = createInfisicalProvider()
      process.env.INFISICAL_PROJECT_ID = 'late-project'
      mockFetch.mockResolvedValueOnce(listReply({ KEY: 'value' }))

      expect(await created.get('KEY')).toBe('value')
      expect(fetchCall(0).url.searchParams.get('workspaceId')).toBe('late-project')
    })
  })

  describe('direct token auth', () => {
    it('lists the environment with the bearer token and exact query', async () => {
      mockFetch.mockResolvedValueOnce(listReply({ API_KEY: 'secret-value', OTHER: 'other' }))

      expect(await createInfisicalProvider().get('API_KEY')).toBe('secret-value')
      expect(mockFetch).toHaveBeenCalledTimes(1)
      const { url, method, headers, init } = fetchCall(0)
      expect(`${url.origin}${url.pathname}`).toBe(`${BASE}/v3/secrets/raw`)
      expect(Object.fromEntries(url.searchParams)).toEqual({
        workspaceId: 'proj-123',
        environment: 'prod',
        secretPath: '/',
        expandSecretReferences: 'true',
        include_imports: 'true',
      })
      expect(method).toBe('GET')
      expect(headers.Authorization).toBe(`Bearer ${TOKEN}`)
      expect(headers.Accept).toBe('application/json')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
    })

    it('prefers an explicit token option over environment client credentials', async () => {
      useUniversalAuth()
      mockFetch.mockResolvedValueOnce(listReply({ KEY: 'v' }))

      await createInfisicalProvider({ token: 'option-token' }).get('KEY')
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(fetchCall(0).headers.Authorization).toBe('Bearer option-token')
    })
  })

  describe('Universal Auth', () => {
    beforeEach(useUniversalAuth)

    it('logs in with the client credentials, then lists with the access token', async () => {
      mockFetch.mockResolvedValueOnce(loginReply()).mockResolvedValueOnce(listReply({ KEY: 'v' }))

      expect(await createInfisicalProvider().get('KEY')).toBe('v')
      const loginCall = fetchCall(0)
      expect(loginCall.url.toString()).toBe(`${BASE}/v1/auth/universal-auth/login`)
      expect(loginCall.method).toBe('POST')
      expect(loginCall.body).toEqual({ clientId: 'client-id', clientSecret: 'client-secret' })
      expect(loginCall.headers['Content-Type']).toBe('application/json')
      expect(loginCall.headers.Authorization).toBeUndefined()
      expect(loginCall.init.redirect).toBe('error')
      expect(fetchCall(1).headers.Authorization).toBe('Bearer access-1')
    })

    it('wins over INFISICAL_TOKEN when both are configured', async () => {
      process.env.INFISICAL_TOKEN = TOKEN
      mockFetch.mockResolvedValueOnce(loginReply()).mockResolvedValueOnce(listReply({}))

      await createInfisicalProvider().get('KEY')
      expect(fetchCall(0).url.pathname).toBe('/api/v1/auth/universal-auth/login')
      expect(fetchCall(1).headers.Authorization).toBe('Bearer access-1')
    })

    it('uses clientId/clientSecret options', async () => {
      mockFetch.mockResolvedValueOnce(loginReply()).mockResolvedValueOnce(listReply({}))

      await createInfisicalProvider({ clientId: 'opt-id', clientSecret: 'opt-secret' }).get('KEY')
      expect(fetchCall(0).body).toEqual({ clientId: 'opt-id', clientSecret: 'opt-secret' })
    })

    it('reuses the cached access token across fetches', async () => {
      mockFetch
        .mockResolvedValueOnce(loginReply())
        .mockResolvedValueOnce(listReply({ KEY: 'a' }))
        .mockResolvedValueOnce(listReply({ KEY: 'b' }))
      const created = createInfisicalProvider({ cacheTtl: 0 })

      expect(await created.get('KEY')).toBe('a')
      expect(await created.get('KEY')).toBe('b')
      expect(mockFetch).toHaveBeenCalledTimes(3)
      expect(fetchCall(2).headers.Authorization).toBe('Bearer access-1')
    })

    it('renews the token shortly before it expires', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
      mockFetch
        .mockResolvedValueOnce(loginReply('access-1', 120))
        .mockResolvedValueOnce(listReply({}))
        .mockResolvedValueOnce(listReply({}))
        .mockResolvedValueOnce(loginReply('access-2', 120))
        .mockResolvedValueOnce(listReply({}))
      const created = createInfisicalProvider({ cacheTtl: 0 })

      await created.get('KEY')
      vi.setSystemTime(new Date('2026-01-01T00:00:59Z'))
      await created.get('KEY')
      vi.setSystemTime(new Date('2026-01-01T00:01:01Z'))
      await created.get('KEY')

      expect(mockFetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
        '/api/v1/auth/universal-auth/login',
        '/api/v3/secrets/raw',
        '/api/v3/secrets/raw',
        '/api/v1/auth/universal-auth/login',
        '/api/v3/secrets/raw',
      ])
      expect(fetchCall(4).headers.Authorization).toBe('Bearer access-2')
    })

    it('shares one login between concurrent calls', async () => {
      mockFetch.mockImplementation(async (input) =>
        String(input).includes('/login') ? loginReply() : listReply({ KEY: 'v' }),
      )
      const created = createInfisicalProvider({ cacheTtl: 0 })

      await Promise.all([created.get('KEY'), created.getMany(['KEY']), created.isAvailable()])
      const logins = mockFetch.mock.calls.filter(([input]) => String(input).includes('/login'))
      expect(logins).toHaveLength(1)
    })

    it('logs in again when the client credentials change', async () => {
      mockFetch
        .mockResolvedValueOnce(loginReply('access-1'))
        .mockResolvedValueOnce(listReply({}))
        .mockResolvedValueOnce(loginReply('access-2'))
        .mockResolvedValueOnce(listReply({}))
      const created = createInfisicalProvider()

      await created.get('KEY')
      process.env.INFISICAL_CLIENT_SECRET = 'rotated-secret'
      await created.get('KEY')
      expect(fetchCall(2).body).toEqual({ clientId: 'client-id', clientSecret: 'rotated-secret' })
      expect(fetchCall(3).headers.Authorization).toBe('Bearer access-2')
    })

    it('renews a cached token Infisical rejects with 401 and retries once', async () => {
      mockFetch
        .mockResolvedValueOnce(loginReply('access-1'))
        .mockResolvedValueOnce(listReply({ KEY: 'a' }))
        .mockResolvedValueOnce(errorReply(401, 'Unauthorized', 'Token expired'))
        .mockResolvedValueOnce(loginReply('access-2'))
        .mockResolvedValueOnce(listReply({ KEY: 'b' }))
      const created = createInfisicalProvider({ cacheTtl: 0 })

      expect(await created.get('KEY')).toBe('a')
      expect(await created.get('KEY')).toBe('b')
      expect(fetchCall(4).headers.Authorization).toBe('Bearer access-2')
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('does not retry a 401 for a token it has just minted', async () => {
      mockFetch
        .mockResolvedValueOnce(loginReply())
        .mockResolvedValueOnce(errorReply(401, 'Unauthorized'))
      const created = createInfisicalProvider({ fallbackToEnv: false })

      const error = await rejectionOf(created.get('KEY'))
      expect(error).toBeInstanceOf(InfisicalApiError)
      expect(error).toMatchObject({ status: 401, code: 'Unauthorized' })
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(trackedEvents()).toHaveLength(1)
    })

    it('treats a rejected login as an access denial (no env fallback)', async () => {
      process.env.__TEST_INFISICAL_KEY__ = 'env-value'
      mockFetch.mockResolvedValueOnce(errorReply(401, 'Unauthorized', 'Invalid credentials'))
      const created = createInfisicalProvider({ fallbackToEnv: true })

      const error = await rejectionOf(created.get('__TEST_INFISICAL_KEY__'))
      expect(error).toBeInstanceOf(InfisicalApiError)
      expect(String(error)).toContain('Infisical API error 401 (Unauthorized): Invalid credentials')
      expect(trackedEvents()[0]).toMatchObject({
        operation: 'get',
        error: { name: 'InfisicalHttp401' },
      })
    })

    it('reports an invalid login reply', async () => {
      mockFetch.mockResolvedValueOnce(Response.json({ accessToken: '', expiresIn: 0 }))
      const created = createInfisicalProvider({ fallbackToEnv: false })

      await expect(created.get('KEY')).rejects.toThrow(
        'Infisical returned an invalid Universal Auth login response.',
      )
      expect(trackedEvents()).toHaveLength(1)
    })
  })

  describe('configuration', () => {
    it.each(['INFISICAL_PROJECT_ID', 'INFISICAL_ENVIRONMENT', 'INFISICAL_TOKEN'] as const)(
      'throws configNotConfiguredError from set() when %s is missing',
      async (key) => {
        delete process.env[key]
        const error = await rejectionOf(createInfisicalProvider().set!('KEY', 'value'))

        const reported = key === 'INFISICAL_TOKEN' ? 'INFISICAL_CLIENT_ID' : key
        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
        expect(String(error)).toContain(`${reported} is not set`)
        expect(mockFetch).not.toHaveBeenCalled()
        expect(trackedEvents()).toEqual([expect.objectContaining({ operation: 'set' })])
      },
    )

    it('names INFISICAL_CLIENT_SECRET when only the client ID is set', async () => {
      delete process.env.INFISICAL_TOKEN
      process.env.INFISICAL_CLIENT_ID = 'client-id'

      await expect(createInfisicalProvider().delete!('KEY')).rejects.toThrow(
        'INFISICAL_CLIENT_SECRET is not set',
      )
    })

    it('falls back to process.env without calling Infisical when unconfigured', async () => {
      delete process.env.INFISICAL_PROJECT_ID
      process.env.__TEST_INFISICAL_KEY__ = 'env-value'

      expect(await createInfisicalProvider().get('__TEST_INFISICAL_KEY__')).toBe('env-value')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('re-throws the configuration error when fallbackToEnv is false', async () => {
      delete process.env.INFISICAL_ENVIRONMENT

      await expect(
        createInfisicalProvider({ fallbackToEnv: false }).get('KEY'),
      ).rejects.toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    })

    it('honors INFISICAL_BASE_URL for login and secret requests', async () => {
      useUniversalAuth()
      process.env.INFISICAL_BASE_URL = 'https://eu.infisical.com/api/'
      mockFetch.mockResolvedValueOnce(loginReply()).mockResolvedValueOnce(listReply({}))

      await createInfisicalProvider().get('KEY')
      expect(fetchCall(0).url.toString()).toBe(
        'https://eu.infisical.com/api/v1/auth/universal-auth/login',
      )
      expect(fetchCall(1).url.pathname).toBe('/api/v3/secrets/raw')
      expect(fetchCall(1).url.origin).toBe('https://eu.infisical.com')
    })

    it('appends /api to a bare self-hosted origin', async () => {
      process.env.INFISICAL_BASE_URL = 'https://infisical.example.com'
      mockFetch.mockResolvedValueOnce(listReply({}))

      await createInfisicalProvider().get('KEY')
      expect(fetchCall(0).url.toString()).toMatch(
        /^https:\/\/infisical\.example\.com\/api\/v3\/secrets\/raw\?/,
      )
    })

    it('prefers the baseUrl option over INFISICAL_BASE_URL', async () => {
      process.env.INFISICAL_BASE_URL = 'https://eu.infisical.com/api'
      mockFetch.mockResolvedValueOnce(listReply({}))

      await createInfisicalProvider({ baseUrl: 'https://vault.example.com/api' }).get('KEY')
      expect(fetchCall(0).url.origin).toBe('https://vault.example.com')
    })

    it('rejects an invalid base URL without calling fetch', async () => {
      process.env.INFISICAL_BASE_URL = 'ftp://infisical.example.com'

      await expect(createInfisicalProvider().set!('KEY', 'v')).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('scopes reads and writes to the secretPath option', async () => {
      mockFetch
        .mockResolvedValueOnce(listReply({}))
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
      const created = createInfisicalProvider({ secretPath: '/billing' })

      await created.get('KEY')
      await created.set!('KEY', 'v')
      expect(fetchCall(0).url.searchParams.get('secretPath')).toBe('/billing')
      expect(fetchCall(1).body).toMatchObject({ secretPath: '/billing' })
    })

    it('can skip imports and reference expansion', async () => {
      mockFetch.mockResolvedValueOnce(
        listReply({ OWN: 'own' }, [{ secretPath: '/', secrets: [entry('IMPORTED', 'x')] }]),
      )
      const created = createInfisicalProvider({
        includeImports: false,
        expandSecretReferences: false,
      })

      expect(await created.getMany(['OWN', 'IMPORTED'])).toEqual({
        OWN: 'own',
        IMPORTED: undefined,
      })
      expect(fetchCall(0).url.searchParams.get('include_imports')).toBe('false')
      expect(fetchCall(0).url.searchParams.get('expandSecretReferences')).toBe('false')
    })
  })

  describe('reading secrets', () => {
    it('returns undefined for a missing key', async () => {
      mockFetch.mockResolvedValueOnce(listReply({ OTHER: 'value' }))

      expect(await createInfisicalProvider().get('MISSING')).toBeUndefined()
    })

    it('returns the requested keys from getMany', async () => {
      mockFetch.mockResolvedValueOnce(listReply({ A: 'a', B: 'b', C: 'c' }))

      expect(await createInfisicalProvider().getMany(['A', 'C', 'MISSING'])).toEqual({
        A: 'a',
        C: 'c',
        MISSING: undefined,
      })
    })

    it('lets own secrets override imports, and later imports override earlier ones', async () => {
      mockFetch.mockResolvedValueOnce(
        listReply({ A: 'own' }, [
          { secretPath: '/shared', secrets: [entry('A', 'import-1'), entry('B', 'import-1')] },
          { secretPath: '/base', secrets: [entry('B', 'import-2'), entry('C', 'import-2')] },
        ]),
      )

      expect(await createInfisicalProvider().getMany(['A', 'B', 'C'])).toEqual({
        A: 'own',
        B: 'import-2',
        C: 'import-2',
      })
    })

    it('lets a personal override win over the shared value', async () => {
      mockFetch.mockResolvedValueOnce(
        Response.json({
          secrets: [entry('KEY', 'personal', { type: 'personal' }), entry('KEY', 'shared')],
          imports: [],
        }),
      )

      expect(await createInfisicalProvider().get('KEY')).toBe('personal')
    })

    it('never serves a value Infisical hides, nor the import it overrides', async () => {
      mockFetch.mockResolvedValueOnce(
        Response.json({
          secrets: [
            entry('HIDDEN', '<hidden-by-infisical>', { secretValueHidden: true }),
            entry('VISIBLE', 'v', { secretValueHidden: false }),
          ],
          imports: [{ secretPath: '/', secrets: [entry('HIDDEN', 'imported')] }],
        }),
      )

      expect(await createInfisicalProvider().getMany(['HIDDEN', 'VISIBLE'])).toEqual({
        HIDDEN: undefined,
        VISIBLE: 'v',
      })
    })

    it('treats prototype names as ordinary keys', async () => {
      mockFetch.mockResolvedValueOnce(listReply({ ['__proto__']: 'stored' }))
      const created = createInfisicalProvider()

      const values = await created.getMany(['__proto__', 'constructor', 'toString'])
      expect(Object.hasOwn(values, '__proto__')).toBe(true)
      expect(values['__proto__']).toBe('stored')
      expect(values.constructor).toBeUndefined()
      expect(values.toString).toBeUndefined()
      expect(await created.get('constructor')).toBeUndefined()
    })

    it('reuses the cached set within the TTL and refetches after it', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      mockFetch
        .mockResolvedValueOnce(listReply({ KEY: 'old' }))
        .mockResolvedValueOnce(listReply({ KEY: 'new' }))
      const created = createInfisicalProvider({ cacheTtl: 1000 })

      expect(await created.get('KEY')).toBe('old')
      expect(await created.get('KEY')).toBe('old')
      expect(mockFetch).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(1001)
      expect(await created.get('KEY')).toBe('new')
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('does not serve a cached set after the configuration changes', async () => {
      mockFetch
        .mockResolvedValueOnce(listReply({ KEY: 'prod' }))
        .mockResolvedValueOnce(listReply({ KEY: 'dev' }))
      const created = createInfisicalProvider()

      expect(await created.get('KEY')).toBe('prod')
      process.env.INFISICAL_ENVIRONMENT = 'dev'
      expect(await created.get('KEY')).toBe('dev')
      expect(fetchCall(1).url.searchParams.get('environment')).toBe('dev')
    })

    it('reports a malformed list without keeping partial values', async () => {
      mockFetch
        .mockResolvedValueOnce(
          Response.json({ secrets: [entry('A', 'untrusted'), { secretKey: 'B', secretValue: 1 }] }),
        )
        .mockResolvedValueOnce(listReply({ A: 'fresh' }))
      const created = createInfisicalProvider()

      expect(await created.getMany(['A', 'B'])).toEqual({ A: undefined, B: undefined })
      expect(trackedEvents()).toHaveLength(1)
      expect(trackedEvents()[0]?.error?.message).toBe('Infisical returned an invalid secret list.')
      expect(await created.get('A')).toBe('fresh')
    })

    it.each([
      ['a non-JSON body', () => new Response('<html>ok</html>', { status: 200 })],
      ['a non-array imports field', () => Response.json({ secrets: [], imports: {} })],
      ['a malformed import', () => Response.json({ secrets: [], imports: [{ secrets: 'x' }] })],
    ])('rejects %s as an invalid list', async (_label, reply) => {
      mockFetch.mockResolvedValueOnce(reply())

      await expect(createInfisicalProvider({ fallbackToEnv: false }).get('A')).rejects.toThrow(
        'Infisical returned an invalid secret list.',
      )
    })
  })

  describe('vendor and network failures', () => {
    it('throws InfisicalApiError with status, code and body, without API error tags', async () => {
      mockFetch.mockResolvedValueOnce(errorReply(503, 'ServiceUnavailable', 'Try again later'))

      const error = await rejectionOf(createInfisicalProvider({ fallbackToEnv: false }).get('K'))
      expect(error).toBeInstanceOf(InfisicalApiError)
      expect(error).toMatchObject({
        name: 'InfisicalApiError',
        status: 503,
        code: 'ServiceUnavailable',
        body: {
          statusCode: 503,
          message: 'Try again later',
          error: 'ServiceUnavailable',
          reqId: 'req-1',
        },
      })
      expect(String(error)).toContain(
        'Infisical API error 503 (ServiceUnavailable): Try again later',
      )
      expect(Object.hasOwn(error as object, 'statusCode')).toBe(false)
      expect(Object.hasOwn(error as object, 'errorKey')).toBe(false)
      expect(trackedEvents()).toEqual([
        {
          bond: 'secrets-infisical',
          operation: 'get',
          error: { name: 'InfisicalHttp503', message: expect.stringContaining('503') },
          detail: 'ServiceUnavailable',
        },
      ])
    })

    it('falls back to process.env on a vendor error by default', async () => {
      process.env.__TEST_INFISICAL_KEY__ = 'env-fallback'
      mockFetch.mockResolvedValueOnce(errorReply(500, 'InternalServerError'))

      expect(await createInfisicalProvider().get('__TEST_INFISICAL_KEY__')).toBe('env-fallback')
      expect(trackBondFailure).toHaveBeenCalledOnce()
    })

    it('never puts a raw non-JSON reply in the error', async () => {
      mockFetch.mockResolvedValueOnce(new Response('<html>private-reply</html>', { status: 502 }))

      const error = await rejectionOf(createInfisicalProvider({ fallbackToEnv: false }).get('K'))
      expect(error).toMatchObject({ status: 502, code: undefined, body: undefined })
      expect(String(error)).toContain('Infisical API error 502: no error details')
      expect(String(error)).not.toContain('private')
      expect(trackedEvents()[0]?.error?.message).not.toContain('private')
    })

    it('joins the issue messages of a 422 validation failure', async () => {
      mockFetch.mockResolvedValueOnce(
        Response.json(
          {
            statusCode: 422,
            error: 'ValidationFailure',
            message: [{ message: 'Required' }, { message: 'Invalid slug' }, 42],
          },
          { status: 422 },
        ),
      )

      await expect(createInfisicalProvider().set!('KEY', 'v')).rejects.toThrow(
        'Infisical API error 422 (ValidationFailure): Required; Invalid slug',
      )
    })

    it('reports a network failure without quoting the underlying error', async () => {
      mockFetch.mockRejectedValueOnce(
        new TypeError(`invalid header Bearer ${TOKEN}`, { cause: { code: 'ECONNREFUSED' } }),
      )

      const error = await rejectionOf(createInfisicalProvider({ fallbackToEnv: false }).get('K'))
      expect(String(error)).toContain('Infisical network request failed (ECONNREFUSED).')
      // The cause keeps only credential-free parts, so a logged cause chain cannot leak.
      expect((error as Error).cause).toEqual({ name: 'TypeError', code: 'ECONNREFUSED' })
      expect(inspect(error, { depth: 10 })).not.toContain(TOKEN)
      expect(trackedEvents()).toHaveLength(1)
      expect(trackedEvents()[0]?.operation).toBe('get')
      expect(trackedEvents()[0]?.error?.message).not.toContain(TOKEN)
    })

    it('names a timeout and bounds every exchange with a 10 s deadline', async () => {
      const timeout = vi.spyOn(AbortSignal, 'timeout')
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

      await expect(createInfisicalProvider({ fallbackToEnv: false }).get('K')).rejects.toThrow(
        'Infisical network request failed (timed out).',
      )
      expect(timeout).toHaveBeenCalledWith(10_000)
    })

    it('reports a reply body that cannot be read', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('private-data'))
            },
          }),
        ),
      )

      const error = await rejectionOf(createInfisicalProvider({ fallbackToEnv: false }).get('K'))
      expect(String(error)).toContain('Infisical response could not be read (network error).')
      expect(String(error)).not.toContain('private')
    })

    it('reports every failed operation exactly once, never following redirects', async () => {
      mockFetch.mockImplementation(async () => new Response('private-reply', { status: 503 }))
      const created = createInfisicalProvider()

      await expect(created.get('constructor')).resolves.toBeUndefined()
      expect(await created.getMany(['__proto__'])).toEqual({ ['__proto__']: undefined })
      await created.syncToEnv!(['MISSING'])
      await expect(created.isAvailable()).resolves.toBe(false)
      await expect(created.set!('KEY', 'private-value')).rejects.toThrow('503')
      await expect(created.delete!('KEY')).rejects.toThrow('503')

      expect(trackedEvents().map((event) => event.operation)).toEqual([
        'get',
        'getMany',
        'syncToEnv',
        'isAvailable',
        'set',
        'delete',
      ])
      for (const event of trackedEvents()) {
        expect(event.bond).toBe('secrets-infisical')
        expect(event.error?.name).toBe('InfisicalHttp503')
        expect(event.error?.message).not.toContain('private')
      }
      for (const [, init] of mockFetch.mock.calls) expect(init?.redirect).toBe('error')
    })
  })

  describe('access denial', () => {
    it.each([401, 403])(
      'clears the cache and refuses env fallback after HTTP %s until reauthorized',
      async (status) => {
        const created = createInfisicalProvider({ fallbackToEnv: true })
        process.env.__TEST_INFISICAL_KEY__ = 'old-environment'
        mockFetch.mockResolvedValueOnce(listReply({ __TEST_INFISICAL_KEY__: 'cached' }))
        expect(await created.get('__TEST_INFISICAL_KEY__')).toBe('cached')

        mockFetch.mockResolvedValueOnce(errorReply(status))
        expect(await created.isAvailable()).toBe(false)

        mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
        await expect(created.get('__TEST_INFISICAL_KEY__')).rejects.toMatchObject({ status })

        mockFetch.mockResolvedValueOnce(listReply({ __TEST_INFISICAL_KEY__: 'fresh' }))
        expect(await created.getMany(['__TEST_INFISICAL_KEY__'])).toEqual({
          __TEST_INFISICAL_KEY__: 'fresh',
        })
      },
    )

    it('never serves a read that began before a denial, even after recovery', async () => {
      const created = createInfisicalProvider()
      let finishRead!: (reply: Response) => void
      mockFetch.mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          finishRead = resolve
        }),
      )
      const pending = created.get('KEY')

      mockFetch.mockResolvedValueOnce(errorReply(403, 'PermissionDenied'))
      await expect(created.getMany(['KEY'])).rejects.toThrow('403')
      mockFetch.mockResolvedValueOnce(listReply({ KEY: 'new' }))
      expect(await created.get('KEY')).toBe('new')

      finishRead(listReply({ KEY: 'stale' }))
      await expect(pending).rejects.toThrow('403')
      expect(await created.get('KEY')).toBe('new')
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })
  })

  describe('set', () => {
    it('updates the secret with PATCH, scoped to project, environment and folder', async () => {
      mockFetch.mockResolvedValueOnce(Response.json({ secret: entry('NEW_KEY', 'new-value') }))

      await createInfisicalProvider().set!('NEW_KEY', 'new-value')
      expect(mockFetch).toHaveBeenCalledTimes(1)
      const { url, method, headers, body } = fetchCall(0)
      expect(url.toString()).toBe(`${BASE}/v3/secrets/raw/NEW_KEY`)
      expect(method).toBe('PATCH')
      expect(headers.Authorization).toBe(`Bearer ${TOKEN}`)
      expect(headers['Content-Type']).toBe('application/json')
      expect(body).toEqual({
        workspaceId: 'proj-123',
        environment: 'prod',
        secretPath: '/',
        type: 'shared',
        secretValue: 'new-value',
      })
    })

    it('URL-encodes the secret key', async () => {
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 200 }))

      await createInfisicalProvider().set!('A/B C', 'v')
      expect(fetchCall(0).url.pathname).toBe('/api/v3/secrets/raw/A%2FB%20C')
    })

    it('creates the secret with POST when the update finds none', async () => {
      mockFetch
        .mockResolvedValueOnce(errorReply(404, 'NotFound', "Secret with name 'NEW' not found"))
        .mockResolvedValueOnce(Response.json({ secret: entry('NEW', 'v') }))

      await createInfisicalProvider().set!('NEW', 'v')
      expect(fetchCall(1).method).toBe('POST')
      expect(fetchCall(1).url.toString()).toBe(`${BASE}/v3/secrets/raw/NEW`)
      expect(fetchCall(1).body).toEqual(fetchCall(0).body)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws other update errors without creating', async () => {
      mockFetch.mockResolvedValueOnce(errorReply(400, 'BadRequest', 'Invalid secret'))

      await expect(createInfisicalProvider().set!('KEY', 'v')).rejects.toThrow(
        'Infisical API error 400 (BadRequest): Invalid secret',
      )
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(trackedEvents()).toEqual([expect.objectContaining({ operation: 'set' })])
    })

    it('throws the create error when the fallback create fails', async () => {
      mockFetch
        .mockResolvedValueOnce(errorReply(404, 'NotFound', 'Folder not found'))
        .mockResolvedValueOnce(errorReply(404, 'NotFound', 'Folder with path /x not found'))

      await expect(createInfisicalProvider().set!('KEY', 'v')).rejects.toThrow(
        'Folder with path /x not found',
      )
      expect(trackedEvents()).toHaveLength(1)
    })

    it('invalidates the cache after a write, even a failed one', async () => {
      mockFetch
        .mockResolvedValueOnce(listReply({ KEY: 'old' }))
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
        .mockResolvedValueOnce(listReply({ KEY: 'new' }))
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockResolvedValueOnce(listReply({ KEY: 'newer' }))
      const created = createInfisicalProvider()

      expect(await created.get('KEY')).toBe('old')
      await created.set!('KEY', 'new')
      expect(await created.get('KEY')).toBe('new')
      await expect(created.set!('KEY', 'newer')).rejects.toThrow('network request failed')
      expect(await created.get('KEY')).toBe('newer')
      expect(mockFetch).toHaveBeenCalledTimes(5)
    })

    it('does not refill the cache from a read that began before the write', async () => {
      const created = createInfisicalProvider()
      let finishRead!: (reply: Response) => void
      mockFetch.mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          finishRead = resolve
        }),
      )
      const pending = created.get('KEY')
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 200 }))
      await created.set!('KEY', 'new')
      finishRead(listReply({ KEY: 'old' }))
      expect(await pending).toBe('old')

      mockFetch.mockResolvedValueOnce(listReply({ KEY: 'new' }))
      expect(await created.get('KEY')).toBe('new')
    })

    it('rejects an empty key without calling Infisical', async () => {
      await expect(createInfisicalProvider().set!('  ', 'v')).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('releases the unused bodies of successful writes', async () => {
      const cancel = vi.fn()
      mockFetch.mockImplementation(async () => new Response(new ReadableStream({ cancel })))
      const created = createInfisicalProvider()

      await created.set!('KEY', 'v')
      await created.delete!('KEY')
      expect(cancel).toHaveBeenCalledTimes(2)
    })
  })

  describe('delete', () => {
    it('deletes the secret with DELETE and the scope body', async () => {
      mockFetch.mockResolvedValueOnce(Response.json({ secret: entry('OLD', 'v') }))

      await createInfisicalProvider({ secretPath: '/app' }).delete!('OLD')
      const { url, method, body } = fetchCall(0)
      expect(url.toString()).toBe(`${BASE}/v3/secrets/raw/OLD`)
      expect(method).toBe('DELETE')
      expect(body).toEqual({
        workspaceId: 'proj-123',
        environment: 'prod',
        secretPath: '/app',
        type: 'shared',
      })
    })

    it('throws a 404 for a secret that does not exist', async () => {
      mockFetch.mockResolvedValueOnce(errorReply(404, 'NotFound', "Secret with name 'X' not found"))

      const error = await rejectionOf(createInfisicalProvider().delete!('X'))
      expect(error).toBeInstanceOf(InfisicalApiError)
      expect(error).toMatchObject({ status: 404, code: 'NotFound' })
      expect(trackedEvents()).toEqual([
        expect.objectContaining({
          operation: 'delete',
          error: expect.objectContaining({ name: 'InfisicalHttp404' }),
        }),
      ])
    })

    it('invalidates the cache', async () => {
      mockFetch
        .mockResolvedValueOnce(listReply({ KEY: 'v' }))
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
        .mockResolvedValueOnce(listReply({}))
      const created = createInfisicalProvider()

      expect(await created.get('KEY')).toBe('v')
      await created.delete!('KEY')
      expect(await created.get('KEY')).toBeUndefined()
    })
  })

  describe('isAvailable', () => {
    it('returns true when the list succeeds, always asking Infisical', async () => {
      mockFetch.mockImplementation(async () => listReply({}))
      const created = createInfisicalProvider()

      expect(await created.isAvailable()).toBe(true)
      expect(await created.isAvailable()).toBe(true)
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('returns false when the request fails', async () => {
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))

      expect(await createInfisicalProvider().isAvailable()).toBe(false)
    })

    it('returns false without calling Infisical when unconfigured', async () => {
      delete process.env.INFISICAL_TOKEN

      expect(await createInfisicalProvider().isAvailable()).toBe(false)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('syncToEnv', () => {
    it('copies only the listed keys that exist', async () => {
      mockFetch.mockResolvedValueOnce(
        listReply({ __TEST_INFISICAL_KEY__: 'synced', __TEST_INFISICAL_OTHER__: 'unlisted' }),
      )

      await createInfisicalProvider().syncToEnv!(['__TEST_INFISICAL_KEY__', 'MISSING_KEY'])
      expect(process.env.__TEST_INFISICAL_KEY__).toBe('synced')
      expect(process.env.__TEST_INFISICAL_OTHER__).toBeUndefined()
      expect(process.env.MISSING_KEY).toBeUndefined()
    })

    it('warns but does not throw when the fetch fails', async () => {
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))

      await expect(createInfisicalProvider().syncToEnv!(['KEY'])).resolves.toBeUndefined()
      expect(consoleWarn).toHaveBeenCalledWith(
        'Failed to sync secrets from Infisical:',
        expect.any(Error),
      )
    })
  })

  describe('fallbackToEnv policy', () => {
    it('logs the error object at error severity when falling back', async () => {
      process.env.__TEST_INFISICAL_KEY__ = 'fallback-value'
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))

      expect(await createInfisicalProvider().get('__TEST_INFISICAL_KEY__')).toBe('fallback-value')
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('falling back to process.env'),
        { error: expect.any(Error) },
      )
    })

    it('re-throws without reading process.env when fallbackToEnv is false', async () => {
      process.env.__TEST_INFISICAL_KEY__ = 'should-not-be-returned'
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))

      await expect(
        createInfisicalProvider({ fallbackToEnv: false }).get('__TEST_INFISICAL_KEY__'),
      ).rejects.toThrow('Infisical network request failed')
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('fallbackToEnv is disabled'),
        { error: expect.any(Error) },
      )
    })

    it('getMany falls back, or re-throws when disabled', async () => {
      process.env.__TEST_INFISICAL_KEY__ = 'env-fallback'
      mockFetch.mockRejectedValue(new TypeError('fetch failed'))

      expect(
        await createInfisicalProvider().getMany(['__TEST_INFISICAL_KEY__', 'MISSING']),
      ).toEqual({ __TEST_INFISICAL_KEY__: 'env-fallback', MISSING: undefined })
      await expect(
        createInfisicalProvider({ fallbackToEnv: false }).getMany(['A']),
      ).rejects.toThrow('Infisical network request failed')
    })

    it('reads INFISICAL_FALLBACK_TO_ENV on each call', async () => {
      const created = createInfisicalProvider()
      process.env.INFISICAL_FALLBACK_TO_ENV = 'off'
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))

      await expect(created.get('ANY_KEY')).rejects.toThrow('Infisical network request failed')
    })

    it('lets the explicit option override INFISICAL_FALLBACK_TO_ENV', async () => {
      process.env.INFISICAL_FALLBACK_TO_ENV = 'false'
      process.env.__TEST_INFISICAL_KEY__ = 'env-wins'
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))

      expect(
        await createInfisicalProvider({ fallbackToEnv: true }).get('__TEST_INFISICAL_KEY__'),
      ).toBe('env-wins')
    })
  })
})
