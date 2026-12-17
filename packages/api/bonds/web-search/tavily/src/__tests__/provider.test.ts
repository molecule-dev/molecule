/**
 * Tests for the Tavily web search provider. `fetch` is stubbed — no network.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'
import { getSecretDefinition } from '@molecule/api-secrets'
import { requireProvider, setProvider } from '@molecule/api-web-search'

import {
  createProvider,
  provider,
  TAVILY_DEFAULT_BASE_URL,
  TavilyApiError,
  TavilyWebSearchProvider,
  webSearchTavilySecretDefinitions,
} from '../index.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()
const mockTrack = vi.mocked(trackBondFailure)

const KEY = 'tvly-test-key'

const TAVILY_RESPONSE = {
  query: 'molecule.dev',
  answer: null,
  images: [],
  results: [
    {
      title: 'Molecule.dev',
      url: 'https://www.molecule.dev/',
      content: 'Ship apps fast.',
      score: 0.92,
      raw_content: null,
    },
    { title: 'Docs', url: 'https://docs.molecule.dev/', content: '', score: 0.81 },
  ],
  response_time: 1.23,
}

/**
 * Build a JSON `Response` the way Tavily answers.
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
 * Read the most recent request the provider made.
 *
 * @returns The URL, init, headers and parsed JSON body of the last fetch call.
 */
const lastRequest = (): {
  url: string
  init: RequestInit
  headers: Headers
  body: Record<string, unknown>
} => {
  const call = mockFetch.mock.calls.at(-1)
  if (!call) throw new Error('fetch was not called')
  const [input, init = {}] = call
  return {
    url: String(input),
    init,
    headers: new Headers(init.headers),
    body: JSON.parse(String(init.body)) as Record<string, unknown>,
  }
}

/**
 * Run a promise that must reject and return what it rejected with.
 *
 * @param promise - The promise.
 * @returns The rejection value.
 */
const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the promise to reject')
}

const originalEnv = {
  TAVILY_API_KEY: process.env.TAVILY_API_KEY,
  TAVILY_BASE_URL: process.env.TAVILY_BASE_URL,
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  process.env.TAVILY_API_KEY = KEY
  delete process.env.TAVILY_BASE_URL
})

afterEach(() => {
  vi.unstubAllGlobals()
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('search', () => {
  it('POSTs the documented request and maps results into the core shape', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, TAVILY_RESPONSE))

    const result = await createProvider().search('molecule.dev', { count: 2 })

    expect(result).toEqual({
      query: 'molecule.dev',
      results: [
        { title: 'Molecule.dev', url: 'https://www.molecule.dev/', description: 'Ship apps fast.' },
        { title: 'Docs', url: 'https://docs.molecule.dev/' },
      ],
    })
    expect(mockFetch).toHaveBeenCalledTimes(1)
    const { url, init, headers, body } = lastRequest()
    expect(url).toBe('https://api.tavily.com/search')
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('error')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(headers.get('authorization')).toBe(`Bearer ${KEY}`)
    expect(headers.get('content-type')).toBe('application/json')
    expect(headers.get('accept')).toBe('application/json')
    expect(body).toEqual({
      query: 'molecule.dev',
      max_results: 2,
      search_depth: 'basic',
      topic: 'general',
      include_answer: false,
    })
    expect(mockTrack).not.toHaveBeenCalled()
  })

  it('never puts the API key in the request body', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, TAVILY_RESPONSE))

    await createProvider().search('molecule.dev')

    const { init, body } = lastRequest()
    expect(String(init.body)).not.toContain(KEY)
    expect(body).not.toHaveProperty('api_key')
  })

  it('reads TAVILY_API_KEY on each search, not at construction', async () => {
    delete process.env.TAVILY_API_KEY
    const lazy = createProvider()
    mockFetch.mockImplementation(async () => jsonResponse(200, TAVILY_RESPONSE))

    process.env.TAVILY_API_KEY = 'tvly-resolved-later'
    await lazy.search('q')
    expect(lastRequest().headers.get('authorization')).toBe('Bearer tvly-resolved-later')

    process.env.TAVILY_API_KEY = 'tvly-rotated'
    await lazy.search('q')
    expect(lastRequest().headers.get('authorization')).toBe('Bearer tvly-rotated')
  })

  it('prefers an explicit apiKey over the env var', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, TAVILY_RESPONSE))

    await createProvider({ apiKey: 'tvly-explicit' }).search('q')

    expect(lastRequest().headers.get('authorization')).toBe('Bearer tvly-explicit')
  })

  it.each([
    [undefined, 5],
    [0, 1],
    [-3, 1],
    [1, 1],
    [20, 20],
    [50, 20],
    [3.7, 3],
    [Number.NaN, 5],
    [Number.POSITIVE_INFINITY, 5],
  ])('clamps count %s to max_results %i', async (count, expected) => {
    mockFetch.mockResolvedValue(jsonResponse(200, TAVILY_RESPONSE))

    await createProvider().search('q', { count })

    expect(lastRequest().body.max_results).toBe(expected)
  })

  it('uses config.count as the default and lets a per-call count win', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, TAVILY_RESPONSE))
    const configured = createProvider({ count: 8 })

    await configured.search('q')
    expect(lastRequest().body.max_results).toBe(8)

    await configured.search('q', { count: 2 })
    expect(lastRequest().body.max_results).toBe(2)
  })

  it('sends the configured searchDepth and topic', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, TAVILY_RESPONSE))

    await createProvider({ searchDepth: 'advanced', topic: 'news' }).search('q')

    expect(lastRequest().body).toMatchObject({ search_depth: 'advanced', topic: 'news' })
  })

  it('does not send country or searchLang (Tavily takes neither in the core form)', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, TAVILY_RESPONSE))

    await createProvider().search('q', { country: 'us', searchLang: 'en' })

    expect(Object.keys(lastRequest().body).sort()).toEqual([
      'include_answer',
      'max_results',
      'query',
      'search_depth',
      'topic',
    ])
  })

  it('discards malformed and non-web result entries', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, {
        query: 'q',
        results: [
          null,
          'just a string',
          42,
          { title: 'no url', content: 'x' },
          { title: 'numeric url', url: 42 },
          { title: 'script', url: 'javascript:alert(1)', content: 'x' },
          { title: 'data', url: 'data:text/html,<script>alert(1)</script>' },
          { title: 'not a url', url: 'not a url' },
          { title: 'relative', url: '/relative/path' },
          { title: 42, url: 'http://plain.example/', content: 7 },
          { title: '  Spaced  ', url: 'https://ok.example/a', content: '  An extract.  ' },
        ],
      }),
    )

    const { results } = await createProvider().search('q', { count: 20 })

    expect(results).toEqual([
      { title: '', url: 'http://plain.example/' },
      { title: 'Spaced', url: 'https://ok.example/a', description: 'An extract.' },
    ])
  })

  it.each([[{ query: 'q' }], [{ query: 'q', results: 'nope' }], [{ query: 'q', results: null }]])(
    'returns no results when results is missing or not an array (%j)',
    async (body) => {
      mockFetch.mockResolvedValue(jsonResponse(200, body))

      await expect(createProvider().search('q')).resolves.toEqual({ query: 'q', results: [] })
    },
  )

  it('falls back to the caller query when Tavily does not echo one', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { query: '  ', results: [] }))

    await expect(createProvider().search('my query')).resolves.toEqual({
      query: 'my query',
      results: [],
    })
  })

  it('never returns more results than requested', async () => {
    const many = Array.from({ length: 6 }, (_, i) => ({
      title: `r${i}`,
      url: `https://example.com/${i}`,
      content: `c${i}`,
    }))
    mockFetch.mockResolvedValue(jsonResponse(200, { query: 'q', results: many }))

    const { results } = await createProvider().search('q', { count: 3 })

    expect(results.map((r) => r.title)).toEqual(['r0', 'r1', 'r2'])
  })

  it('returns only query and results from plain search, even if an answer comes back', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { ...TAVILY_RESPONSE, answer: 'Unasked.' }))

    const result = await createProvider().search('molecule.dev')

    expect(Object.keys(result).sort()).toEqual(['query', 'results'])
  })
})

describe('input validation', () => {
  it.each([[''], ['   ']])('refuses an empty query (%j) before any request', async (query) => {
    await expect(createProvider().search(query)).rejects.toBeInstanceOf(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('refuses a query over 400 characters before any request', async () => {
    const error = await rejectionOf(createProvider().search('x'.repeat(401)))

    expect(error).toBeInstanceOf(RangeError)
    expect((error as RangeError).message).toContain('401 characters')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('accepts a query of exactly 400 characters', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { results: [] }))

    await createProvider().search('x'.repeat(400))

    expect(mockFetch).toHaveBeenCalledTimes(1)
  })
})

describe('configuration', () => {
  it('throws configNotConfiguredError without TAVILY_API_KEY, before any request', async () => {
    delete process.env.TAVILY_API_KEY

    const error = await rejectionOf(createProvider().search('q'))

    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toContain('TAVILY_API_KEY is not set')
    expect((error as Error).message).toContain('https://app.tavily.com')
    expect(mockFetch).not.toHaveBeenCalled()
    expect(mockTrack).not.toHaveBeenCalled()
  })

  it('treats an empty TAVILY_API_KEY as missing', async () => {
    process.env.TAVILY_API_KEY = ''

    await expect(createProvider().search('q')).rejects.toMatchObject({
      errorKey: 'config.notConfigured',
    })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('exports the default base URL', () => {
    expect(TAVILY_DEFAULT_BASE_URL).toBe('https://api.tavily.com')
  })

  it('honors TAVILY_BASE_URL, read at search time, and trims trailing slashes', async () => {
    const lazy = createProvider()
    process.env.TAVILY_BASE_URL = 'https://proxy.example.com/tavily//'
    mockFetch.mockResolvedValue(jsonResponse(200, TAVILY_RESPONSE))

    await lazy.search('q')

    expect(lastRequest().url).toBe('https://proxy.example.com/tavily/search')
  })

  it('prefers config.baseUrl over TAVILY_BASE_URL', async () => {
    process.env.TAVILY_BASE_URL = 'https://env.example.com'
    mockFetch.mockResolvedValue(jsonResponse(200, TAVILY_RESPONSE))

    await createProvider({ baseUrl: 'https://config.example.com/' }).search('q')

    expect(lastRequest().url).toBe('https://config.example.com/search')
  })

  it.each([['http://localhost:8787'], ['http://127.0.0.1:8787'], ['http://[::1]:8787']])(
    'accepts plain http for a loopback mock (%s)',
    async (baseUrl) => {
      mockFetch.mockResolvedValue(jsonResponse(200, TAVILY_RESPONSE))

      await createProvider({ baseUrl }).search('q')

      expect(lastRequest().url).toBe(`${baseUrl}/search`)
    },
  )

  it.each([
    ['http://proxy.example.com', 'must use https:'],
    ['ftp://files.example.com', 'must use https:'],
    ['not a url', 'not a valid absolute URL'],
  ])('refuses base URL %s before sending the key', async (baseUrl, message) => {
    process.env.TAVILY_BASE_URL = baseUrl

    const error = await rejectionOf(createProvider().search('q'))

    expect(error).toBeInstanceOf(TypeError)
    expect((error as TypeError).message).toContain(message)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('does not echo a refused base URL (it may embed credentials)', async () => {
    const error = await rejectionOf(
      createProvider({ baseUrl: 'http://' + 'user:hunter2' + '@proxy.example.com' }).search('q'),
    )

    expect((error as Error).message).not.toContain('hunter2')
  })
})

describe('vendor errors', () => {
  it.each([
    [400, 'bad_request'],
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'http_error'],
    [429, 'rate_limited'],
    [432, 'plan_limit_exceeded'],
    [433, 'pay_as_you_go_limit_exceeded'],
    [500, 'server_error'],
    [503, 'server_error'],
  ])('maps a %i response to TavilyApiError code %s and tracks it', async (status, code) => {
    const body = { detail: { error: `Tavily says ${status}` } }
    mockFetch.mockResolvedValue(jsonResponse(status, body))

    const error = await rejectionOf(createProvider().search('secret query text'))

    expect(error).toBeInstanceOf(TavilyApiError)
    const apiError = error as TavilyApiError
    expect(apiError.name).toBe('TavilyApiError')
    expect(apiError.status).toBe(status)
    expect(apiError.code).toBe(code)
    expect(apiError.body).toEqual(body)
    expect(apiError.message).toContain(`Tavily says ${status}`)
    // Not tagged: API middleware must answer 500, not echo Tavily's status.
    expect(apiError).not.toHaveProperty('statusCode')
    expect(apiError).not.toHaveProperty('errorKey')
    expect(mockTrack).toHaveBeenCalledTimes(1)
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'web-search-tavily',
      operation: 'search',
      error: { name: `TavilyHttp${status}` },
      detail: code,
    })
    const reported = JSON.stringify(mockTrack.mock.calls)
    expect(reported).not.toContain(KEY)
    expect(reported).not.toContain('secret query text')
  })

  it('joins FastAPI-style validation details into the message', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(422, { detail: [{ msg: 'field required' }, { msg: 'bad topic' }, 'junk'] }),
    )

    const error = (await rejectionOf(createProvider().search('q'))) as TavilyApiError

    expect(error.code).toBe('bad_request')
    expect(error.message).toContain('field required; bad topic')
  })

  it.each([
    [{ detail: 'plain detail' }, 'plain detail'],
    [{ error: 'top-level error' }, 'top-level error'],
    [{ message: 'top-level message' }, 'top-level message'],
  ])('reads the message from %j', async (body, message) => {
    mockFetch.mockResolvedValue(jsonResponse(400, body))

    const error = (await rejectionOf(createProvider().search('q'))) as TavilyApiError

    expect(error.message).toContain(message)
  })

  it('reports a gateway HTML page with its status and a body snippet', async () => {
    mockFetch.mockResolvedValue(new Response('<html>Bad Gateway</html>', { status: 502 }))

    const error = (await rejectionOf(createProvider().search('q'))) as TavilyApiError

    expect(error).toBeInstanceOf(TavilyApiError)
    expect(error.status).toBe(502)
    expect(error.code).toBe('server_error')
    expect(error.body).toBeUndefined()
    expect(error.message).toContain('Bad Gateway')
    expect(mockTrack).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'TavilyHttp502' }, detail: 'server_error' }),
    )
  })

  it('says so when an error response has no body', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 500 }))

    const error = (await rejectionOf(createProvider().search('q'))) as TavilyApiError

    expect(error.message).toContain('no response body')
  })

  it.each([['<html>maintenance</html>'], ['[1,2,3]'], ['']])(
    'refuses a 2xx body that is not a JSON object (%j)',
    async (text) => {
      mockFetch.mockResolvedValue(new Response(text, { status: 200 }))

      const error = (await rejectionOf(createProvider().search('q'))) as TavilyApiError

      expect(error).toBeInstanceOf(TavilyApiError)
      expect(error.status).toBe(200)
      expect(error.code).toBe('invalid_response')
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'web-search-tavily',
        operation: 'search',
        error: { name: 'TavilyInvalidResponse' },
        detail: 'invalid_response',
      })
    },
  )
})

describe('network failures', () => {
  it('wraps a failed request in TavilyApiError and tracks it', async () => {
    const cause = new TypeError('fetch failed')
    mockFetch.mockRejectedValue(cause)

    const error = (await rejectionOf(createProvider().search('q'))) as TavilyApiError

    expect(error).toBeInstanceOf(TavilyApiError)
    expect(error.status).toBe(0)
    expect(error.code).toBe('network_error')
    expect(error.cause).toBe(cause)
    expect(error.message).toContain('fetch failed')
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'web-search-tavily',
      operation: 'search',
      error: { name: 'TavilyNetworkError' },
      detail: 'network_error',
    })
  })

  it('wraps a non-Error rejection as a network failure', async () => {
    mockFetch.mockRejectedValue('socket hang up')

    const error = (await rejectionOf(createProvider().search('q'))) as TavilyApiError

    expect(error.code).toBe('network_error')
    expect(error.message).toContain('socket hang up')
  })

  it('reports a timeout with the configured limit and tracks it', async () => {
    mockFetch.mockRejectedValue(new DOMException('The operation timed out.', 'TimeoutError'))

    const error = (await rejectionOf(
      createProvider({ timeoutMs: 1234 }).search('q'),
    )) as TavilyApiError

    expect(error).toBeInstanceOf(TavilyApiError)
    expect(error.status).toBe(0)
    expect(error.code).toBe('timeout')
    expect(error.message).toContain('1234 ms')
    expect(mockTrack).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'TavilyTimeout' }, detail: 'timeout' }),
    )
  })

  it('treats a body stream that fails mid-read as a network failure', async () => {
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new TypeError('terminated'))
      },
    })
    mockFetch.mockResolvedValue(new Response(broken, { status: 200 }))

    const error = (await rejectionOf(createProvider().search('q'))) as TavilyApiError

    expect(error.code).toBe('network_error')
    expect(mockTrack).toHaveBeenCalledTimes(1)
  })
})

describe('searchWithAnswer', () => {
  it('requests and returns Tavily’s generated answer', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, { ...TAVILY_RESPONSE, answer: '  Molecule ships apps.  ' }),
    )

    const result = await createProvider().searchWithAnswer('molecule.dev', { count: 1 })

    expect(lastRequest().body).toEqual({
      query: 'molecule.dev',
      max_results: 1,
      search_depth: 'basic',
      topic: 'general',
      include_answer: true,
    })
    expect(result).toEqual({
      query: 'molecule.dev',
      answer: 'Molecule ships apps.',
      results: [
        { title: 'Molecule.dev', url: 'https://www.molecule.dev/', description: 'Ship apps fast.' },
      ],
    })
  })

  it.each([[null], [''], ['   '], [42]])('omits a missing or blank answer (%j)', async (answer) => {
    mockFetch.mockResolvedValue(jsonResponse(200, { ...TAVILY_RESPONSE, answer }))

    const result = await createProvider().searchWithAnswer('molecule.dev')

    expect(result).not.toHaveProperty('answer')
  })

  it('tracks failures under its own operation name', async () => {
    mockFetch.mockResolvedValue(jsonResponse(429, { detail: { error: 'slow down' } }))

    await expect(createProvider().searchWithAnswer('q')).rejects.toBeInstanceOf(TavilyApiError)

    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'web-search-tavily',
      operation: 'search-with-answer',
      error: { name: 'TavilyHttp429' },
      detail: 'rate_limited',
    })
  })
})

describe('provider export', () => {
  it('exposes the WebSearchProvider shape plus searchWithAnswer', () => {
    expect(provider).toBeInstanceOf(TavilyWebSearchProvider)
    expect(provider.name).toBe('tavily')
    expect(typeof provider.search).toBe('function')
    expect(typeof provider.searchWithAnswer).toBe('function')
    expect(createProvider()).not.toBe(provider)
  })

  it('bonds through the core and searches with the env key', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, TAVILY_RESPONSE))

    setProvider(provider)
    const bonded = requireProvider()
    const result = await bonded.search('molecule.dev', { count: 1 })

    expect(bonded).toBe(provider)
    expect(result.results).toHaveLength(1)
    expect(lastRequest().headers.get('authorization')).toBe(`Bearer ${KEY}`)
  })

  it('registers its secret definitions on import', () => {
    expect(webSearchTavilySecretDefinitions.map((d) => d.key)).toEqual([
      'TAVILY_API_KEY',
      'TAVILY_BASE_URL',
    ])
    expect(getSecretDefinition('TAVILY_API_KEY')).toMatchObject({
      required: true,
      helpUrl: 'https://app.tavily.com',
    })
    expect(getSecretDefinition('TAVILY_BASE_URL')).toMatchObject({ required: false })
  })
})
