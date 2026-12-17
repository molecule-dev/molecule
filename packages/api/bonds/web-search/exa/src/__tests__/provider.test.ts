/**
 * Tests for the Exa web search provider.
 *
 * `fetch` is stubbed throughout — no test touches the network.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import {
  createProvider,
  EXA_DEFAULT_BASE_URL,
  ExaApiError,
  ExaWebSearchProvider,
  provider,
} from '../provider.js'
import type { ExaSearchRequestBody } from '../types.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()
const mockTrack = vi.mocked(trackBondFailure)

const EXA_RESPONSE = {
  requestId: 'req_123',
  results: [
    {
      id: 'https://www.molecule.dev/',
      title: 'Molecule.dev',
      url: 'https://www.molecule.dev/',
      highlights: ['Ship full-stack\n apps fast.', '  Swap providers freely. '],
    },
    { id: 'https://docs.molecule.dev/', title: 'Docs', url: 'https://docs.molecule.dev/' },
  ],
  costDollars: { total: 0.007 },
}

/**
 * Builds a JSON `Response` the way Exa answers.
 *
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/**
 * Makes every fetch answer with a fresh JSON response (a body reads only once).
 *
 * @param status - HTTP status.
 * @param body - JSON body.
 */
const respondWith = (status: number, body: unknown): void => {
  mockFetch.mockImplementation(() => Promise.resolve(jsonResponse(status, body)))
}

/**
 * Reads the single request the provider made.
 *
 * @returns The URL, init, headers and parsed JSON body of the first fetch call.
 */
const lastRequest = (): {
  url: string
  init: RequestInit | undefined
  headers: Headers
  body: ExaSearchRequestBody
} => {
  const call = mockFetch.mock.calls[0]
  if (!call) throw new Error('fetch was not called')
  const [input, init] = call
  return {
    url: String(input),
    init,
    headers: new Headers(init?.headers),
    body: JSON.parse(String(init?.body)) as ExaSearchRequestBody,
  }
}

/**
 * Runs a search and returns what it threw.
 *
 * @param run - The search to run.
 * @returns The rejection value.
 */
const rejectionOf = async (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => {
      throw new Error('expected the search to reject')
    },
    (error: unknown) => error,
  )

describe('api-web-search-exa provider', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv, EXA_API_KEY: 'exa_test_key' }
    delete process.env.EXA_BASE_URL
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    process.env = originalEnv
  })

  describe('request', () => {
    it('POSTs the documented body to /search with the x-api-key header', async () => {
      respondWith(200, EXA_RESPONSE)

      await createProvider().search('molecule.dev')

      const { url, init, headers, body } = lastRequest()
      expect(url).toBe('https://api.exa.ai/search')
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('error')
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      expect(headers.get('x-api-key')).toBe('exa_test_key')
      expect(headers.get('content-type')).toBe('application/json')
      expect(headers.get('accept')).toBe('application/json')
      expect(headers.has('authorization')).toBe(false)
      expect(body).toEqual({
        query: 'molecule.dev',
        numResults: 5,
        type: 'auto',
        contents: { highlights: { maxCharacters: 400 } },
      })
    })

    it('uses config.searchType and the text snippet source when configured', async () => {
      respondWith(200, EXA_RESPONSE)

      await createProvider({ searchType: 'lite', snippet: 'text' }).search('q')

      const { body } = lastRequest()
      expect(body.type).toBe('lite')
      expect(body.contents).toEqual({ text: { maxCharacters: 400 } })
    })

    it.each([
      [0, 1],
      [-3, 1],
      [2.7, 2],
      [20, 20],
      [50, 20],
      [Number.NaN, 5],
    ])('clamps count %s to numResults %s', async (count, expected) => {
      respondWith(200, EXA_RESPONSE)

      await createProvider().search('q', { count })

      expect(lastRequest().body.numResults).toBe(expected)
    })

    it('falls back to config.count when the call passes none', async () => {
      respondWith(200, EXA_RESPONSE)

      await createProvider({ count: 12 }).search('q')

      expect(lastRequest().body.numResults).toBe(12)
    })

    it('sends country as an upper-case userLocation and never sends searchLang', async () => {
      respondWith(200, EXA_RESPONSE)

      await createProvider().search('q', { country: 'gb', searchLang: 'en' })

      const { body } = lastRequest()
      expect(body.userLocation).toBe('GB')
      expect(JSON.stringify(body)).not.toContain('searchLang')
      expect(Object.keys(body).sort()).toEqual([
        'contents',
        'numResults',
        'query',
        'type',
        'userLocation',
      ])
    })

    it('uses config.country as the default and lets the call override it', async () => {
      respondWith(200, EXA_RESPONSE)
      const exa = createProvider({ country: 'de' })

      await exa.search('q')
      await exa.search('q', { country: 'fr' })

      const bodies = mockFetch.mock.calls.map(
        ([, init]) => JSON.parse(String(init?.body)) as ExaSearchRequestBody,
      )
      expect(bodies.map((b) => b.userLocation)).toEqual(['DE', 'FR'])
    })

    it.each([
      ['auto', 15_000],
      ['lite', 15_000],
      ['deep-lite', 60_000],
      ['deep', 60_000],
    ] as const)('times a %s search out after %i ms by default', async (searchType, ms) => {
      respondWith(200, EXA_RESPONSE)
      const timeout = vi.spyOn(AbortSignal, 'timeout')

      await createProvider({ searchType }).search('q')

      expect(timeout).toHaveBeenCalledWith(ms)
    })

    it('honors config.timeoutMs', async () => {
      respondWith(200, EXA_RESPONSE)
      const timeout = vi.spyOn(AbortSignal, 'timeout')

      await createProvider({ searchType: 'deep', timeoutMs: 2_500 }).search('q')

      expect(timeout).toHaveBeenCalledWith(2_500)
    })
  })

  describe('response mapping', () => {
    it('maps results into the core shape with highlights as the description', async () => {
      respondWith(200, EXA_RESPONSE)

      const result = await createProvider().search('molecule.dev', { count: 2 })

      expect(result).toEqual({
        query: 'molecule.dev',
        results: [
          {
            title: 'Molecule.dev',
            url: 'https://www.molecule.dev/',
            description: 'Ship full-stack apps fast. ... Swap providers freely.',
          },
          { title: 'Docs', url: 'https://docs.molecule.dev/' },
        ],
      })
      expect(result.results[1]).not.toHaveProperty('description')
    })

    it('falls back to summary, then text, and to the URL for a missing title', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(200, {
          results: [
            { url: 'https://a.example/', title: '', highlights: [], summary: 'A summary.' },
            { url: 'https://b.example/', title: null, text: 'Page\n\ntext.' },
            { url: 'https://c.example/', title: 'C', highlights: ['  ', ''], text: 'C text.' },
          ],
        }),
      )

      const { results } = await createProvider().search('q')

      expect(results).toEqual([
        { title: 'https://a.example/', url: 'https://a.example/', description: 'A summary.' },
        { title: 'https://b.example/', url: 'https://b.example/', description: 'Page text.' },
        { title: 'C', url: 'https://c.example/', description: 'C text.' },
      ])
    })

    it('drops entries without a URL and non-object entries', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(200, {
          results: [
            null,
            'junk',
            { title: 'No URL' },
            { title: 'Kept', url: 'https://k.example/' },
          ],
        }),
      )

      const { results } = await createProvider().search('q')

      expect(results).toEqual([{ title: 'Kept', url: 'https://k.example/' }])
    })

    it('caps a long snippet at 400 characters', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(200, {
          results: [{ title: 'Long', url: 'https://l.example/', text: 'word '.repeat(200) }],
        }),
      )

      const { results } = await createProvider().search('q')

      const description = results[0]?.description ?? ''
      expect(description.length).toBeLessThanOrEqual(400)
      expect(description.endsWith('...')).toBe(true)
    })

    it('returns an empty list when Exa finds nothing', async () => {
      mockFetch.mockResolvedValue(jsonResponse(200, { requestId: 'r', results: [] }))

      await expect(createProvider().search('q')).resolves.toEqual({ query: 'q', results: [] })
    })
  })

  describe('local validation', () => {
    it('refuses an empty or oversized query before any request', async () => {
      const exa = createProvider()

      await expect(exa.search('')).rejects.toBeInstanceOf(TypeError)
      await expect(exa.search('   ')).rejects.toBeInstanceOf(TypeError)
      await expect(exa.search('x'.repeat(401))).rejects.toBeInstanceOf(RangeError)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrack).not.toHaveBeenCalled()
    })

    it('accepts a query of exactly 400 characters', async () => {
      respondWith(200, EXA_RESPONSE)

      await createProvider().search('x'.repeat(400))

      expect(lastRequest().body.query).toHaveLength(400)
    })

    it.each(['usa', 'u', '12', 'u s'])('refuses country %j before any request', async (country) => {
      await expect(createProvider().search('q', { country })).rejects.toBeInstanceOf(RangeError)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrack).not.toHaveBeenCalled()
    })
  })

  describe('configuration', () => {
    it('throws configNotConfiguredError without EXA_API_KEY, before any request', async () => {
      delete process.env.EXA_API_KEY

      const error = await rejectionOf(createProvider().search('q'))

      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('EXA_API_KEY is not set')
      expect((error as Error).message).toContain('https://dashboard.exa.ai/api-keys')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrack).not.toHaveBeenCalled()
    })

    it('treats an empty EXA_API_KEY as missing', async () => {
      process.env.EXA_API_KEY = ''

      await expect(createProvider().search('q')).rejects.toMatchObject({
        errorKey: 'config.notConfigured',
      })
    })

    it('reads EXA_API_KEY on every search, not at construction', async () => {
      delete process.env.EXA_API_KEY
      respondWith(200, EXA_RESPONSE)
      const exa = createProvider()

      await expect(exa.search('q')).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
      process.env.EXA_API_KEY = 'exa_late_key'
      await exa.search('q')

      expect(lastRequest().headers.get('x-api-key')).toBe('exa_late_key')
    })

    it('prefers config.apiKey over EXA_API_KEY', async () => {
      respondWith(200, EXA_RESPONSE)

      await createProvider({ apiKey: 'exa_config_key' }).search('q')

      expect(lastRequest().headers.get('x-api-key')).toBe('exa_config_key')
    })

    it('honors EXA_BASE_URL, read per search, trimming trailing slashes', async () => {
      respondWith(200, EXA_RESPONSE)
      const exa = createProvider()
      process.env.EXA_BASE_URL = 'https://exa-proxy.example.com/v1//'

      await exa.search('q')

      expect(lastRequest().url).toBe('https://exa-proxy.example.com/v1/search')
    })

    it('prefers config.baseUrl over EXA_BASE_URL', async () => {
      respondWith(200, EXA_RESPONSE)
      process.env.EXA_BASE_URL = 'https://env-proxy.example.com'

      await createProvider({ baseUrl: 'https://config-proxy.example.com/' }).search('q')

      expect(lastRequest().url).toBe('https://config-proxy.example.com/search')
    })

    it('allows plain http only for a loopback proxy', async () => {
      respondWith(200, EXA_RESPONSE)

      await createProvider({ baseUrl: 'http://localhost:8787' }).search('q')

      expect(lastRequest().url).toBe('http://localhost:8787/search')
    })

    it.each(['http://exa-proxy.example.com', 'ftp://exa.example.com', 'not a url'])(
      'refuses base URL %j without sending the key or echoing the value',
      async (baseUrl) => {
        process.env.EXA_BASE_URL = baseUrl

        const error = await rejectionOf(createProvider().search('q'))

        expect(error).toBeInstanceOf(TypeError)
        expect((error as Error).message).toContain('EXA_BASE_URL')
        expect((error as Error).message).not.toContain(baseUrl)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('exports the default base URL', () => {
      expect(EXA_DEFAULT_BASE_URL).toBe('https://api.exa.ai')
    })
  })

  describe('vendor failures', () => {
    it('maps a 401 envelope to ExaApiError and emits bond.failure with the tag', async () => {
      const envelope = { requestId: 'req_9', error: 'Invalid API key', tag: 'AUTHENTICATION_ERROR' }
      mockFetch.mockResolvedValue(jsonResponse(401, envelope))

      const error = await rejectionOf(createProvider().search('q'))

      expect(error).toBeInstanceOf(ExaApiError)
      const exaError = error as ExaApiError
      expect(exaError.name).toBe('ExaApiError')
      expect(exaError.status).toBe(401)
      expect(exaError.code).toBe('AUTHENTICATION_ERROR')
      expect(exaError.body).toEqual(envelope)
      expect(exaError.message).toBe('Exa API error 401 (AUTHENTICATION_ERROR): Invalid API key')
      expect(exaError).not.toHaveProperty('statusCode')
      expect(exaError).not.toHaveProperty('errorKey')
      expect(mockTrack).toHaveBeenCalledTimes(1)
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'web-search-exa',
        operation: 'search',
        error: { name: 'ExaHttp401' },
        detail: 'AUTHENTICATION_ERROR',
      })
    })

    it.each([
      [400, 'INVALID_REQUEST'],
      [402, 'API_KEY_BUDGET_EXCEEDED'],
      [429, 'RATE_LIMIT_ERROR'],
      [500, 'SERVER_ERROR'],
      [503, 'SERVICE_UNAVAILABLE'],
    ])('maps a %i refusal to ExaApiError', async (status, tag) => {
      mockFetch.mockResolvedValue(jsonResponse(status, { requestId: 'r', error: 'refused', tag }))

      const error = await rejectionOf(createProvider().search('q'))

      expect(error).toBeInstanceOf(ExaApiError)
      expect(error).toMatchObject({ status, code: tag })
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'web-search-exa',
        operation: 'search',
        error: { name: `ExaHttp${status}` },
        detail: tag,
      })
    })

    it('reports a non-JSON gateway error with its status and a body snippet', async () => {
      mockFetch.mockResolvedValue(new Response('<html>Bad Gateway</html>', { status: 502 }))

      const error = await rejectionOf(createProvider().search('q'))

      expect(error).toBeInstanceOf(ExaApiError)
      const exaError = error as ExaApiError
      expect(exaError.status).toBe(502)
      expect(exaError.code).toBeUndefined()
      expect(exaError.body).toBeUndefined()
      expect(exaError.message).toContain('Bad Gateway')
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'web-search-exa',
        operation: 'search',
        error: { name: 'ExaHttp502' },
      })
    })

    it('reports an empty error body', async () => {
      mockFetch.mockResolvedValue(new Response('', { status: 500 }))

      await expect(createProvider().search('q')).rejects.toThrow(
        'Exa API error 500: no response body',
      )
    })

    it.each([
      ['a non-JSON body', new Response('<html>ok</html>', { status: 200 })],
      ['a body without results', jsonResponse(200, { requestId: 'r' })],
      ['a non-array results field', jsonResponse(200, { results: {} })],
    ])('rejects a 2xx response with %s as ExaInvalidResponse', async (_label, response) => {
      mockFetch.mockResolvedValue(response)

      const error = await rejectionOf(createProvider().search('q'))

      expect(error).toBeInstanceOf(ExaApiError)
      expect(error).toMatchObject({ status: 200, code: undefined })
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'web-search-exa',
        operation: 'search',
        error: { name: 'ExaInvalidResponse' },
      })
    })

    it('rethrows a network failure unchanged and emits bond.failure', async () => {
      const networkError = new TypeError('fetch failed')
      mockFetch.mockRejectedValue(networkError)

      const error = await rejectionOf(createProvider().search('q'))

      expect(error).toBe(networkError)
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'web-search-exa',
        operation: 'search',
        error: { name: 'ExaNetworkError' },
      })
    })

    it('classifies a timeout as ExaTimeout', async () => {
      const timeoutError = new DOMException('The operation timed out.', 'TimeoutError')
      mockFetch.mockRejectedValue(timeoutError)

      const error = await rejectionOf(createProvider().search('q'))

      expect(error).toBe(timeoutError)
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'web-search-exa',
        operation: 'search',
        error: { name: 'ExaTimeout' },
      })
    })
  })

  describe('exports', () => {
    it('exports a ready provider singleton named exa', async () => {
      expect(provider.name).toBe('exa')
      expect(typeof provider.search).toBe('function')
      expect(provider).toBeInstanceOf(ExaWebSearchProvider)

      respondWith(200, EXA_RESPONSE)
      process.env.EXA_API_KEY = 'exa_singleton_key'
      await provider.search('q')

      expect(lastRequest().headers.get('x-api-key')).toBe('exa_singleton_key')
    })

    it('createProvider returns a fresh ExaWebSearchProvider', () => {
      const a = createProvider()
      const b = createProvider({ searchType: 'lite' })

      expect(a).toBeInstanceOf(ExaWebSearchProvider)
      expect(a).not.toBe(b)
      expect(a.name).toBe('exa')
    })

    it('re-exports the public API from the package barrel', async () => {
      const barrel = await import('../index.js')

      expect(barrel.provider).toBe(provider)
      expect(barrel.createProvider).toBe(createProvider)
      expect(barrel.ExaApiError).toBe(ExaApiError)
      expect(barrel.EXA_DEFAULT_BASE_URL).toBe('https://api.exa.ai')
      expect(barrel.webSearchExaSecretDefinitions.map((d) => d.key)).toEqual([
        'EXA_API_KEY',
        'EXA_BASE_URL',
      ])
    })
  })
})
