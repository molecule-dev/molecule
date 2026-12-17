/**
 * Tests for the Firecrawl web search provider (`search`).
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import { FIRECRAWL_DEFAULT_BASE_URL, FirecrawlApiError } from '../client.js'
import * as barrel from '../index.js'
import { createProvider, FirecrawlWebSearchProvider, provider } from '../provider.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const SEARCH_RESPONSE = {
  success: true,
  data: [
    {
      title: 'Molecule.dev',
      url: 'https://www.molecule.dev/',
      description: 'Ship apps fast.',
    },
    {
      title: '',
      url: 'https://docs.molecule.dev/start',
      description: '',
      markdown: '# Getting   started\n\nInstall the CLI\nand run it.',
      metadata: { title: 'Docs: start', sourceURL: 'https://docs.molecule.dev/start' },
    },
    { title: 'Bare', url: 'https://example.com/bare' },
    { title: 'Script link', url: 'javascript:alert(1)', description: 'xss' },
    { title: 'No URL', description: 'dropped' },
    'not an object',
  ],
}

/**
 * Builds a JSON `Response` the way Firecrawl answers.
 *
 * @param status - HTTP status.
 * @param body - JSON body (a string is sent as-is).
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/**
 * Reads the single request the provider made.
 *
 * @returns The URL, init, headers and parsed JSON body of the first fetch call.
 */
const firstRequest = (): {
  url: string
  init: RequestInit | undefined
  headers: Headers
  body: Record<string, unknown>
} => {
  const call = mockFetch.mock.calls[0]
  if (!call) throw new Error('fetch was not called')
  const [input, init] = call
  return {
    url: String(input),
    init,
    headers: new Headers(init?.headers),
    body: JSON.parse(String(init?.body)) as Record<string, unknown>,
  }
}

/**
 * Runs a promise expected to reject and returns the rejection.
 *
 * @param promise - The promise.
 * @returns The rejection value.
 */
const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => {
      throw new Error('expected a rejection')
    },
    (error: unknown) => error,
  )

describe('api-web-search-firecrawl search', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.FIRECRAWL_API_KEY = 'fc-test-key'
    delete process.env.FIRECRAWL_BASE_URL
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  it('POSTs the search to /v1/search with Bearer auth and normalizes data[]', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, SEARCH_RESPONSE))

    const result = await createProvider().search('molecule.dev', {
      count: 3,
      country: 'us',
      searchLang: 'en',
    })

    const { url, init, headers, body } = firstRequest()
    expect(url).toBe('https://api.firecrawl.dev/v1/search')
    expect(init?.method).toBe('POST')
    expect(init?.redirect).toBe('error')
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    expect(headers.get('authorization')).toBe('Bearer fc-test-key')
    expect(headers.get('content-type')).toBe('application/json')
    expect(headers.get('accept')).toBe('application/json')
    expect(body).toEqual({ query: 'molecule.dev', limit: 3, lang: 'en', country: 'us' })

    expect(result).toEqual({
      query: 'molecule.dev',
      results: [
        { title: 'Molecule.dev', url: 'https://www.molecule.dev/', description: 'Ship apps fast.' },
        {
          title: 'Docs: start',
          url: 'https://docs.molecule.dev/start',
          description: '# Getting started Install the CLI and run it.',
        },
        { title: 'Bare', url: 'https://example.com/bare' },
      ],
    })
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('caps a markdown-derived description at 300 characters and titles a hit by its URL', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, {
        success: true,
        data: [{ url: 'https://example.com/long', markdown: 'x'.repeat(1000) }],
      }),
    )

    const { results } = await createProvider().search('long')

    expect(results).toEqual([
      {
        title: 'https://example.com/long',
        url: 'https://example.com/long',
        description: 'x'.repeat(300),
      },
    ])
  })

  it('sends Firecrawl defaults: limit 5 and no lang/country when none are given', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, { success: true, data: [] }))

    const result = await createProvider().search('q')

    expect(firstRequest().body).toEqual({ query: 'q', limit: 5 })
    expect(result).toEqual({ query: 'q', results: [] })
  })

  it('uses config defaults when a call passes none, and call options over them', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, { success: true, data: [] }))
    const configured = createProvider({ count: 8, country: 'de', searchLang: 'de' })

    await configured.search('q')
    await configured.search('q', { count: 2, country: 'fr', searchLang: 'fr' })

    const bodies = mockFetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
    expect(bodies[0]).toEqual({ query: 'q', limit: 8, lang: 'de', country: 'de' })
    expect(bodies[1]).toEqual({ query: 'q', limit: 2, lang: 'fr', country: 'fr' })
  })

  it.each([
    [0, 1],
    [-4, 1],
    [50, 20],
    [3.7, 3],
    [Number.NaN, 5],
    [Number.POSITIVE_INFINITY, 5],
  ])('clamps count %d to limit %d', async (count, limit) => {
    mockFetch.mockImplementation(async () => jsonResponse(200, { success: true, data: [] }))

    await createProvider().search('q', { count })

    expect(firstRequest().body.limit).toBe(limit)
  })

  it('treats a response without a data array as no results', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, { success: true }))

    await expect(createProvider().search('q')).resolves.toEqual({ query: 'q', results: [] })
  })

  it('refuses an empty, blank or oversized query locally, before any request', async () => {
    const search = createProvider()

    await expect(search.search('')).rejects.toBeInstanceOf(TypeError)
    await expect(search.search('   ')).rejects.toBeInstanceOf(TypeError)
    await expect(search.search('x'.repeat(401))).rejects.toBeInstanceOf(RangeError)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('accepts a query of exactly 400 characters', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, { success: true, data: [] }))

    await createProvider().search('x'.repeat(400))

    expect(firstRequest().body.query).toBe('x'.repeat(400))
  })

  it('throws the tagged config.notConfigured error without FIRECRAWL_API_KEY, before any request', async () => {
    delete process.env.FIRECRAWL_API_KEY

    const error = await rejectionOf(createProvider().search('q'))

    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toContain('FIRECRAWL_API_KEY')
    expect((error as Error).message).toContain('https://www.firecrawl.dev/app/api-keys')
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('reads FIRECRAWL_API_KEY on each call, not when the provider is created', async () => {
    delete process.env.FIRECRAWL_API_KEY
    const search = createProvider()
    mockFetch.mockImplementation(async () => jsonResponse(200, { success: true, data: [] }))

    process.env.FIRECRAWL_API_KEY = 'fc-resolved-later'
    await search.search('q')

    expect(firstRequest().headers.get('authorization')).toBe('Bearer fc-resolved-later')
  })

  it('prefers an explicit apiKey over FIRECRAWL_API_KEY', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, { success: true, data: [] }))

    await createProvider({ apiKey: 'fc-explicit' }).search('q')

    expect(firstRequest().headers.get('authorization')).toBe('Bearer fc-explicit')
  })

  it('honors FIRECRAWL_BASE_URL (trailing slash trimmed), with an explicit baseUrl winning', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, { success: true, data: [] }))
    process.env.FIRECRAWL_BASE_URL = 'http://localhost:3002/v1/'

    await createProvider().search('q')
    await createProvider({ baseUrl: 'https://proxy.example.com/firecrawl/v1' }).search('q')

    expect(String(mockFetch.mock.calls[0]?.[0])).toBe('http://localhost:3002/v1/search')
    expect(String(mockFetch.mock.calls[1]?.[0])).toBe(
      'https://proxy.example.com/firecrawl/v1/search',
    )
  })

  it('refuses a non-http(s) base URL before sending the key anywhere', async () => {
    process.env.FIRECRAWL_BASE_URL = 'ftp://files.example.com/v1'

    await expect(createProvider().search('q')).rejects.toThrow(/FIRECRAWL_BASE_URL/)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('applies the configured timeout to the request signal', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    mockFetch.mockImplementation(async () => jsonResponse(200, { success: true, data: [] }))

    await createProvider({ timeoutMs: 1234 }).search('q')
    await createProvider().search('q')

    expect(timeout).toHaveBeenNthCalledWith(1, 1234)
    expect(timeout).toHaveBeenNthCalledWith(2, 30_000)
    timeout.mockRestore()
  })

  it.each([
    [400, 'BAD_REQUEST', 'Bad Request'],
    [401, undefined, 'Unauthorized: Invalid token'],
    [402, undefined, 'Payment required to access this resource.'],
    [429, 'RATE_LIMIT', 'Rate limit exceeded.'],
    [500, undefined, 'An unexpected error occurred.'],
  ])(
    'maps a %i refusal to an untagged FirecrawlApiError and reports it',
    async (status, code, message) => {
      const errorBody = { success: false, error: message, ...(code ? { code } : {}) }
      mockFetch.mockImplementation(async () => jsonResponse(status, errorBody))

      const error = await rejectionOf(createProvider().search('q'))

      expect(error).toBeInstanceOf(FirecrawlApiError)
      const apiError = error as FirecrawlApiError
      expect(apiError.name).toBe('FirecrawlApiError')
      expect(apiError.status).toBe(status)
      expect(apiError.code).toBe(code)
      expect(apiError.body).toEqual(errorBody)
      expect(apiError.message).toContain(message)
      expect(apiError).not.toHaveProperty('statusCode')
      expect(apiError).not.toHaveProperty('errorKey')
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'web-search-firecrawl',
        operation: 'search',
        error: { name: `FirecrawlHttp${status}` },
        ...(code ? { detail: code } : {}),
      })
    },
  )

  it('reports a non-JSON gateway error with its status and a body snippet', async () => {
    mockFetch.mockResolvedValue(
      new Response(`<html>Bad Gateway${' '.repeat(500)}x</html>`, { status: 502 }),
    )

    const error = await rejectionOf(createProvider().search('q'))

    expect(error).toBeInstanceOf(FirecrawlApiError)
    const apiError = error as FirecrawlApiError
    expect(apiError.status).toBe(502)
    expect(apiError.body).toBeUndefined()
    expect(apiError.message).toContain('Bad Gateway')
    expect(apiError.message.length).toBeLessThan(260)
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'search', error: { name: 'FirecrawlHttp502' } }),
    )
  })

  it('reports an empty error body as "no response body"', async () => {
    mockFetch.mockResolvedValue(new Response('', { status: 503 }))

    const error = await rejectionOf(createProvider().search('q'))

    expect((error as FirecrawlApiError).message).toBe('Firecrawl API error 503: no response body')
  })

  it('treats a 200 with success:false as a FirecrawlApiError', async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse(200, { success: false, error: 'Search failed' }),
    )

    const error = await rejectionOf(createProvider().search('q'))

    expect(error).toBeInstanceOf(FirecrawlApiError)
    expect((error as FirecrawlApiError).status).toBe(200)
    expect((error as FirecrawlApiError).message).toContain('Search failed')
    expect(trackBondFailure).toHaveBeenCalledTimes(1)
  })

  it('treats a 200 with a non-JSON body as a FirecrawlApiError', async () => {
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))

    const error = await rejectionOf(createProvider().search('q'))

    expect(error).toBeInstanceOf(FirecrawlApiError)
    expect((error as FirecrawlApiError).status).toBe(200)
    expect(trackBondFailure).toHaveBeenCalledTimes(1)
  })

  it('rethrows a network failure unchanged and reports it', async () => {
    const networkError = new TypeError('fetch failed')
    mockFetch.mockRejectedValue(networkError)

    const error = await rejectionOf(createProvider().search('q'))

    expect(error).toBe(networkError)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'web-search-firecrawl',
      operation: 'search',
      error: { name: 'TypeError' },
    })
  })

  it('rethrows a timeout unchanged and reports it', async () => {
    const timeoutError = new DOMException(
      'The operation was aborted due to timeout',
      'TimeoutError',
    )
    mockFetch.mockRejectedValue(timeoutError)

    const error = await rejectionOf(createProvider().search('q'))

    expect(error).toBe(timeoutError)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'web-search-firecrawl',
      operation: 'search',
      error: { name: 'TimeoutError' },
    })
  })

  it('exports a ready provider named "firecrawl" that resolves env per call', async () => {
    expect(provider.name).toBe('firecrawl')
    expect(typeof provider.search).toBe('function')
    expect(provider).toBeInstanceOf(FirecrawlWebSearchProvider)
    expect(createProvider().name).toBe('firecrawl')

    mockFetch.mockImplementation(async () => jsonResponse(200, SEARCH_RESPONSE))
    await expect(provider.search('molecule.dev')).resolves.toMatchObject({ query: 'molecule.dev' })
  })

  it('exposes the public API through the barrel and keeps request helpers internal', () => {
    expect(FIRECRAWL_DEFAULT_BASE_URL).toBe('https://api.firecrawl.dev/v1')
    expect(barrel.FIRECRAWL_DEFAULT_BASE_URL).toBe(FIRECRAWL_DEFAULT_BASE_URL)
    expect(barrel.FirecrawlApiError).toBe(FirecrawlApiError)
    expect(barrel.provider).toBe(provider)
    expect(typeof barrel.createProvider).toBe('function')
    expect(typeof barrel.scrapeUrl).toBe('function')
    expect(barrel.webSearchFirecrawlSecretDefinitions.map((d) => d.key)).toEqual([
      'FIRECRAWL_API_KEY',
      'FIRECRAWL_BASE_URL',
    ])
    expect(barrel).not.toHaveProperty('firecrawlPost')
    expect(barrel).not.toHaveProperty('resolveApiKey')
  })
})
