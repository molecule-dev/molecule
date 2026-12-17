/**
 * Tests for the Algolia HTTP transport: request shape, lazy configuration,
 * error mapping, failure telemetry and task polling. `fetch` is mocked, so
 * nothing reaches the network.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'
import { getSecretDefinition } from '@molecule/api-secrets'

import { searchAlgoliaSecretDefinitions } from '../secrets.js'
import {
  ALGOLIA_DEFAULT_READ_BASE_URL,
  ALGOLIA_DEFAULT_REQUEST_TIMEOUT_MS,
  ALGOLIA_DEFAULT_TASK_TIMEOUT_MS,
  ALGOLIA_DEFAULT_WRITE_BASE_URL,
  AlgoliaApiError,
  algoliaRequest,
  waitForAlgoliaTask,
} from '../transport.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/**
 * Builds a JSON `Response` the way Algolia answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/**
 * Reads one request the transport made.
 * @param index - Which fetch call.
 * @returns The URL, init and headers of that call.
 */
const sent = (index = 0): { url: string; init: RequestInit; headers: Headers } => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init] = call
  return { url: String(input), init: init ?? {}, headers: new Headers(init?.headers) }
}

const search = {
  operation: 'search',
  method: 'POST',
  target: 'read',
  path: '/1/indexes/products/query',
  body: { query: 'widget' },
} as const

describe('Algolia transport', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.ALGOLIA_APP_ID = 'APP123'
    process.env.ALGOLIA_API_KEY = 'test-key'
    delete process.env.ALGOLIA_BASE_URL
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('defaults', () => {
    it('exports Algolia base URLs and timeouts', () => {
      expect(ALGOLIA_DEFAULT_READ_BASE_URL).toBe('https://{appId}-dsn.algolia.net')
      expect(ALGOLIA_DEFAULT_WRITE_BASE_URL).toBe('https://{appId}.algolia.net')
      expect(ALGOLIA_DEFAULT_REQUEST_TIMEOUT_MS).toBe(30_000)
      expect(ALGOLIA_DEFAULT_TASK_TIMEOUT_MS).toBe(30_000)
    })
  })

  describe('secrets', () => {
    it('registers its secret definitions at import time', () => {
      expect(getSecretDefinition('ALGOLIA_APP_ID')?.required).toBe(true)
      expect(getSecretDefinition('ALGOLIA_API_KEY')?.required).toBe(true)
      expect(getSecretDefinition('ALGOLIA_BASE_URL')?.required).toBe(false)
    })

    it('describes every secret with a label, instructions, a help URL and an example', () => {
      expect(searchAlgoliaSecretDefinitions.map((definition) => definition.key)).toEqual([
        'ALGOLIA_APP_ID',
        'ALGOLIA_API_KEY',
        'ALGOLIA_BASE_URL',
      ])
      for (const definition of searchAlgoliaSecretDefinitions) {
        expect(definition.description).toMatch(/^Algolia [^—]+ — \S/)
        expect(definition.helpUrl).toMatch(/^https:\/\//)
        expect(definition.example).toBeTruthy()
        expect(typeof definition.required).toBe('boolean')
      }
    })
  })

  describe('algoliaRequest', () => {
    it('sends a read to the search host with the auth headers and a JSON body', async () => {
      mockFetch.mockResolvedValue(json(200, { hits: [], nbHits: 0 }))

      const result = await algoliaRequest(undefined, search)

      expect(result).toEqual({ hits: [], nbHits: 0 })
      expect(mockFetch).toHaveBeenCalledTimes(1)
      const { url, init, headers } = sent()
      expect(url).toBe('https://APP123-dsn.algolia.net/1/indexes/products/query')
      expect(init.method).toBe('POST')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(headers.get('x-algolia-application-id')).toBe('APP123')
      expect(headers.get('x-algolia-api-key')).toBe('test-key')
      expect(headers.get('content-type')).toBe('application/json')
      expect(JSON.parse(String(init.body))).toEqual({ query: 'widget' })
    })

    it('sends a write to the main host, without a body or content type when there is none', async () => {
      mockFetch.mockResolvedValue(json(200, { taskID: 1 }))

      await algoliaRequest(undefined, {
        operation: 'delete',
        method: 'DELETE',
        target: 'write',
        path: '/1/indexes/products/p1',
      })

      const { url, init, headers } = sent()
      expect(url).toBe('https://APP123.algolia.net/1/indexes/products/p1')
      expect(init.method).toBe('DELETE')
      expect(init.body).toBeUndefined()
      expect(headers.has('content-type')).toBe(false)
    })

    it('sends reads and writes to ALGOLIA_BASE_URL when it is set', async () => {
      process.env.ALGOLIA_BASE_URL = 'https://search-proxy.example.com/algolia//'
      mockFetch.mockImplementation(async () => json(200, {}))

      await algoliaRequest(undefined, search)
      await algoliaRequest(undefined, { ...search, target: 'write' })

      expect(sent(0).url).toBe('https://search-proxy.example.com/algolia/1/indexes/products/query')
      expect(sent(1).url).toBe('https://search-proxy.example.com/algolia/1/indexes/products/query')
    })

    it('prefers options over the environment', async () => {
      process.env.ALGOLIA_BASE_URL = 'https://ignored.example.com'
      mockFetch.mockResolvedValue(json(200, {}))

      await algoliaRequest(
        { appId: 'OTHERAPP', apiKey: 'other-key', baseUrl: 'http://localhost:8765' },
        search,
      )

      const { url, headers } = sent()
      expect(url).toBe('http://localhost:8765/1/indexes/products/query')
      expect(headers.get('x-algolia-application-id')).toBe('OTHERAPP')
      expect(headers.get('x-algolia-api-key')).toBe('other-key')
    })

    it('reads the environment on each call, not at import time', async () => {
      mockFetch.mockImplementation(async () => json(200, {}))

      await algoliaRequest(undefined, search)
      process.env.ALGOLIA_APP_ID = 'LATERAPP'
      process.env.ALGOLIA_API_KEY = 'later-key'
      await algoliaRequest(undefined, search)

      expect(sent(0).url).toBe('https://APP123-dsn.algolia.net/1/indexes/products/query')
      expect(sent(1).url).toBe('https://LATERAPP-dsn.algolia.net/1/indexes/products/query')
      expect(sent(1).headers.get('x-algolia-api-key')).toBe('later-key')
    })

    it('throws a config-missing error naming ALGOLIA_APP_ID when it is not set', async () => {
      delete process.env.ALGOLIA_APP_ID

      await expect(algoliaRequest(undefined, search)).rejects.toMatchObject({
        statusCode: 503,
        errorKey: 'config.notConfigured',
        message: expect.stringContaining('ALGOLIA_APP_ID is not set'),
      })
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'search-algolia',
        operation: 'search',
        error: { name: 'AlgoliaError' },
      })
    })

    it('throws a config-missing error naming ALGOLIA_API_KEY when it is not set', async () => {
      process.env.ALGOLIA_API_KEY = ''

      await expect(algoliaRequest(undefined, search)).rejects.toMatchObject({
        statusCode: 503,
        errorKey: 'config.notConfigured',
        message: expect.stringContaining('ALGOLIA_API_KEY is not set'),
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('refuses an application ID that could change the request host', async () => {
      process.env.ALGOLIA_APP_ID = 'evil.example.com/'

      await expect(algoliaRequest(undefined, search)).rejects.toThrow(
        /not an Algolia application ID/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('maps a 4xx JSON error body to an AlgoliaApiError and reports it', async () => {
      mockFetch.mockResolvedValue(
        json(403, { message: 'Invalid Application-ID or API key', status: 403 }),
      )

      const error = await algoliaRequest(undefined, search).catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(AlgoliaApiError)
      expect(error).toMatchObject({
        name: 'AlgoliaApiError',
        status: 403,
        code: undefined,
        body: { message: 'Invalid Application-ID or API key', status: 403 },
        message: 'Algolia API error 403: Invalid Application-ID or API key',
      })
      // Not tagged: the API middleware must answer 500, not echo Algolia's status.
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'search-algolia',
        operation: 'search',
        error: { name: 'AlgoliaHttp403' },
      })
    })

    it('keeps a machine-readable code when the error body carries one', async () => {
      mockFetch.mockResolvedValue(json(429, { message: 'Too many requests', code: 'rate_limit' }))

      await expect(algoliaRequest(undefined, search)).rejects.toMatchObject({
        status: 429,
        code: 'rate_limit',
        message: 'Algolia API error 429 (rate_limit): Too many requests',
      })
    })

    it('maps a 5xx non-JSON body to an AlgoliaApiError carrying the raw text', async () => {
      mockFetch.mockResolvedValue(new Response('<html>Bad Gateway</html>', { status: 502 }))

      await expect(algoliaRequest(undefined, search)).rejects.toMatchObject({
        name: 'AlgoliaApiError',
        status: 502,
        body: undefined,
        message: 'Algolia API error 502: <html>Bad Gateway</html>',
      })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'search-algolia',
        operation: 'search',
        error: { name: 'AlgoliaHttp502' },
      })
    })

    it('says so when an error response has no body', async () => {
      mockFetch.mockResolvedValue(new Response('', { status: 500 }))

      await expect(algoliaRequest(undefined, search)).rejects.toThrow(
        'Algolia API error 500: no response body',
      )
    })

    it('reports a network failure and rethrows it unchanged', async () => {
      const failure = new TypeError('fetch failed')
      mockFetch.mockRejectedValue(failure)

      await expect(algoliaRequest(undefined, search)).rejects.toBe(failure)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'search-algolia',
        operation: 'search',
        error: { name: 'AlgoliaError' },
      })
    })

    it('aborts a request that outlasts requestTimeoutMs', async () => {
      mockFetch.mockImplementation(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
          }),
      )

      await expect(algoliaRequest({ requestTimeoutMs: 5 }, search)).rejects.toMatchObject({
        name: 'TimeoutError',
      })
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
    })

    it('resolves undefined for a 404 the caller allows, without reporting a failure', async () => {
      mockFetch.mockResolvedValue(json(404, { message: 'ObjectID does not exist', status: 404 }))

      await expect(
        algoliaRequest(undefined, {
          operation: 'getDocument',
          method: 'GET',
          target: 'read',
          path: '/1/indexes/products/missing',
          allowNotFound: true,
        }),
      ).resolves.toBeUndefined()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws on a 404 the caller did not allow', async () => {
      mockFetch.mockResolvedValue(
        json(404, { message: 'Index products does not exist', status: 404 }),
      )

      await expect(algoliaRequest(undefined, search)).rejects.toMatchObject({
        name: 'AlgoliaApiError',
        status: 404,
      })
    })

    it('rejects a successful response that is not a JSON object', async () => {
      mockFetch.mockResolvedValue(new Response('<html>Sign in</html>', { status: 200 }))

      await expect(algoliaRequest(undefined, search)).rejects.toThrow(/not a JSON object/)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'search-algolia',
        operation: 'search',
        error: { name: 'AlgoliaError' },
      })
    })
  })

  describe('waitForAlgoliaTask', () => {
    const task = { operation: 'index', indexName: 'my index', taskID: 42 }

    it('asks the search host for the task and resolves once it is published', async () => {
      mockFetch.mockResolvedValue(json(200, { status: 'published' }))

      await waitForAlgoliaTask(undefined, task)

      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(sent().url).toBe('https://APP123-dsn.algolia.net/1/indexes/my%20index/task/42')
      expect(sent().init.method).toBe('GET')
    })

    it('resolves at once when the write response carried no task ID', async () => {
      await waitForAlgoliaTask(undefined, { ...task, taskID: undefined })
      await waitForAlgoliaTask(undefined, { ...task, taskID: 'abc' })

      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('polls with a growing delay until the task is published', async () => {
      vi.useFakeTimers()
      mockFetch
        .mockResolvedValueOnce(json(200, { status: 'notPublished' }))
        .mockResolvedValueOnce(json(200, { status: 'notPublished' }))
        .mockResolvedValueOnce(json(200, { status: 'published' }))

      let done = false
      const pending = waitForAlgoliaTask(undefined, task).then(() => {
        done = true
      })

      await vi.advanceTimersByTimeAsync(0)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(200)
      expect(mockFetch).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(399)
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(done).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await pending
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })

    it('throws and reports a timeout when the task is not published in time', async () => {
      vi.useFakeTimers()
      mockFetch.mockImplementation(async () => json(200, { status: 'notPublished' }))

      const outcome = expect(waitForAlgoliaTask({ taskTimeoutMs: 500 }, task)).rejects.toThrow(
        'Algolia did not publish the write within 500 ms. It may still complete.',
      )
      await vi.advanceTimersByTimeAsync(1000)
      await outcome

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'search-algolia',
        operation: 'index',
        error: { name: 'AlgoliaTaskTimeout' },
      })
    })

    it('waits past the default timeout when taskTimeoutMs is 0', async () => {
      vi.useFakeTimers()
      // 20 unpublished polls take 42 s of backoff, more than the 30 s default.
      let polls = 0
      mockFetch.mockImplementation(async () =>
        json(200, { status: ++polls > 20 ? 'published' : 'notPublished' }),
      )

      const pending = waitForAlgoliaTask({ taskTimeoutMs: 0 }, task)
      await vi.advanceTimersByTimeAsync(60_000)
      await pending

      expect(mockFetch).toHaveBeenCalledTimes(21)
    })

    it('gives up at the default timeout otherwise', async () => {
      vi.useFakeTimers()
      mockFetch.mockImplementation(async () => json(200, { status: 'notPublished' }))

      const outcome = expect(waitForAlgoliaTask(undefined, task)).rejects.toThrow(/within 30000 ms/)
      await vi.advanceTimersByTimeAsync(60_000)
      await outcome
    })

    it('rethrows a failed task lookup', async () => {
      mockFetch.mockResolvedValue(json(403, { message: 'Method not allowed with this API key' }))

      await expect(waitForAlgoliaTask(undefined, task)).rejects.toBeInstanceOf(AlgoliaApiError)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'search-algolia',
        operation: 'index',
        error: { name: 'AlgoliaHttp403' },
      })
    })
  })
})
