/**
 * Tests for the Firecrawl `scrapeUrl` helper.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import { FirecrawlApiError } from '../client.js'
import { scrapeUrl } from '../scrape.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const SCRAPE_RESPONSE = {
  success: true,
  data: {
    markdown: '# Pricing\n\nPlans start free.',
    html: '<h1>Pricing</h1><p>Plans start free.</p>',
    metadata: {
      title: 'Pricing | Example',
      description: 'Plans and pricing',
      language: 'en',
      sourceURL: 'https://example.com/pricing',
      url: 'https://www.example.com/pricing',
      statusCode: 200,
      'og:image': ['https://example.com/a.png', 'https://example.com/b.png'],
    },
  },
}

/**
 * Builds a JSON `Response` the way Firecrawl answers.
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
 * Reads the single request the helper made.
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

describe('api-web-search-firecrawl scrapeUrl', () => {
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

  it('POSTs the target to /v1/scrape for markdown and returns the normalized page', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, SCRAPE_RESPONSE))

    const page = await scrapeUrl('https://example.com/pricing')

    const { url, init, headers, body } = firstRequest()
    expect(url).toBe('https://api.firecrawl.dev/v1/scrape')
    expect(init?.method).toBe('POST')
    expect(init?.redirect).toBe('error')
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    expect(headers.get('authorization')).toBe('Bearer fc-test-key')
    expect(headers.get('content-type')).toBe('application/json')
    expect(body).toEqual({ url: 'https://example.com/pricing', formats: ['markdown'] })

    expect(page).toEqual({
      url: 'https://www.example.com/pricing',
      title: 'Pricing | Example',
      markdown: '# Pricing\n\nPlans start free.',
      metadata: SCRAPE_RESPONSE.data.metadata,
    })
    expect(page).not.toHaveProperty('html')
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('requests and returns HTML, onlyMainContent and waitFor when asked', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, SCRAPE_RESPONSE))

    const page = await scrapeUrl('https://example.com/pricing', {
      includeHtml: true,
      onlyMainContent: false,
      waitForMs: 1500,
    })

    expect(firstRequest().body).toEqual({
      url: 'https://example.com/pricing',
      formats: ['markdown', 'html'],
      onlyMainContent: false,
      waitFor: 1500,
    })
    expect(page.html).toBe('<h1>Pricing</h1><p>Plans start free.</p>')
  })

  it('normalizes the target URL before sending it', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, SCRAPE_RESPONSE))

    await scrapeUrl('  HTTPS://Example.com  ')

    expect(firstRequest().body.url).toBe('https://example.com/')
  })

  it.each([
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'ftp://example.com/file.txt',
    'mailto:someone@example.com',
    '/relative/path',
    'not a url',
    '',
    '   ',
  ])('refuses %j before any request', async (target) => {
    const error = await rejectionOf(scrapeUrl(target))

    expect(error).toBeInstanceOf(TypeError)
    expect((error as Error).message).toMatch(/http\(s\)/)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('refuses a non-string target', async () => {
    await expect(scrapeUrl(42 as unknown as string)).rejects.toBeInstanceOf(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('falls back to sourceURL, then the requested URL, and reads array metadata titles', async () => {
    mockFetch
      .mockResolvedValueOnce(
        jsonResponse(200, {
          success: true,
          data: {
            markdown: 'a',
            metadata: { title: ['', 'Second title'], sourceURL: 'https://example.com/a' },
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          success: true,
          data: { markdown: 'b', metadata: { url: 'javascript:alert(1)' } },
        }),
      )
      .mockResolvedValueOnce(jsonResponse(200, { success: true, data: {} }))

    const a = await scrapeUrl('https://example.com/a')
    const b = await scrapeUrl('https://example.com/b')
    const c = await scrapeUrl('https://example.com/c')

    expect(a).toMatchObject({ url: 'https://example.com/a', title: 'Second title', markdown: 'a' })
    expect(b).toMatchObject({ url: 'https://example.com/b', title: '', markdown: 'b' })
    expect(c).toEqual({ url: 'https://example.com/c', title: '', markdown: '' })
  })

  it('keeps a 404 target page as a successful scrape with its status in metadata', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, {
        success: true,
        data: { markdown: 'Not found', metadata: { statusCode: 404, error: 'Not Found' } },
      }),
    )

    const page = await scrapeUrl('https://example.com/missing')

    expect(page.metadata?.statusCode).toBe(404)
    expect(page.metadata?.error).toBe('Not Found')
  })

  it('throws the tagged config.notConfigured error without FIRECRAWL_API_KEY, before any request', async () => {
    delete process.env.FIRECRAWL_API_KEY

    const error = await rejectionOf(scrapeUrl('https://example.com'))

    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toContain('FIRECRAWL_API_KEY')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('honors apiKey/baseUrl overrides and FIRECRAWL_BASE_URL', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, SCRAPE_RESPONSE))
    process.env.FIRECRAWL_BASE_URL = 'http://localhost:3002/v1'

    await scrapeUrl('https://example.com')
    await scrapeUrl('https://example.com', {
      apiKey: 'fc-explicit',
      baseUrl: 'https://proxy.example.com/v1/',
    })

    const [first, second] = mockFetch.mock.calls
    expect(String(first?.[0])).toBe('http://localhost:3002/v1/scrape')
    expect(new Headers(first?.[1]?.headers).get('authorization')).toBe('Bearer fc-test-key')
    expect(String(second?.[0])).toBe('https://proxy.example.com/v1/scrape')
    expect(new Headers(second?.[1]?.headers).get('authorization')).toBe('Bearer fc-explicit')
  })

  it('applies a 60 s default timeout and honors timeoutMs', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    mockFetch.mockImplementation(async () => jsonResponse(200, SCRAPE_RESPONSE))

    await scrapeUrl('https://example.com')
    await scrapeUrl('https://example.com', { timeoutMs: 5000 })

    expect(timeout).toHaveBeenNthCalledWith(1, 60_000)
    expect(timeout).toHaveBeenNthCalledWith(2, 5000)
    timeout.mockRestore()
  })

  it.each([
    [402, 'Insufficient credits to perform this request.'],
    [408, 'Request timed out'],
    [500, 'An unexpected error occurred.'],
  ])(
    'maps a %i refusal to FirecrawlApiError and reports it as a scrape failure',
    async (status, message) => {
      mockFetch.mockResolvedValue(
        jsonResponse(status, { success: false, error: message, code: 'SCRAPE_FAILED' }),
      )

      const error = await rejectionOf(scrapeUrl('https://example.com'))

      expect(error).toBeInstanceOf(FirecrawlApiError)
      expect((error as FirecrawlApiError).status).toBe(status)
      expect((error as FirecrawlApiError).code).toBe('SCRAPE_FAILED')
      expect((error as FirecrawlApiError).message).toBe(
        `Firecrawl API error ${status} (SCRAPE_FAILED): ${message}`,
      )
      expect(error).not.toHaveProperty('statusCode')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'web-search-firecrawl',
        operation: 'scrape',
        error: { name: `FirecrawlHttp${status}` },
        detail: 'SCRAPE_FAILED',
      })
    },
  )

  it('rethrows a network failure unchanged and reports it as a scrape failure', async () => {
    const networkError = new TypeError('fetch failed')
    mockFetch.mockRejectedValue(networkError)

    const error = await rejectionOf(scrapeUrl('https://example.com'))

    expect(error).toBe(networkError)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'web-search-firecrawl',
      operation: 'scrape',
      error: { name: 'TypeError' },
    })
  })
})
