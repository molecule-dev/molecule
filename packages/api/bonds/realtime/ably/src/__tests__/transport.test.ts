/**
 * Tests for the Ably REST transport: key resolution, request shape (HTTP
 * Basic auth, version header, base URL), error mapping, failure telemetry and
 * pagination.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockTrackBondFailure } = vi.hoisted(() => ({ mockTrackBondFailure: vi.fn() }))

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: (...args: unknown[]) => mockTrackBondFailure(...args),
}))

import {
  ABLY_API_VERSION,
  ABLY_DEFAULT_BASE_URL,
  ABLY_DEFAULT_REQUEST_TIMEOUT_MS,
  AblyApiError,
  ablyList,
  ablyRequest,
  isAblyRecord,
  parseAblyJson,
  resolveAblyKey,
  trackAblyOperation,
} from '../transport.js'

const KEY = 'appId.keyId:keySecret'
const BASIC = `Basic ${Buffer.from(KEY).toString('base64')}`

const fetchMock = vi.fn<typeof fetch>()

/**
 * Builds a JSON response.
 * @param body - The JSON body; `undefined` sends an empty body.
 * @param status - The HTTP status.
 * @param headers - Extra response headers.
 * @returns The response.
 */
function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? '' : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

/**
 * Reads the n-th request `fetch` was called with.
 * @param index - The call index (negative counts from the end).
 * @returns The URL, the init and its headers.
 */
function request(index = -1): { url: string; init: RequestInit; headers: Headers } {
  const call = fetchMock.mock.calls.at(index)
  if (!call) throw new Error('fetch was not called')
  const [input, init = {}] = call
  return { url: String(input), init, headers: new Headers(init.headers) }
}

/**
 * Captures what a promise rejects with.
 * @param promise - The promise expected to reject.
 * @returns The rejection value.
 */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the promise to reject')
}

beforeEach(() => {
  fetchMock.mockReset()
  mockTrackBondFailure.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  vi.stubEnv('ABLY_API_KEY', undefined)
  vi.stubEnv('ABLY_BASE_URL', undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('resolveAblyKey', () => {
  it('splits the key into its public name and its secret', () => {
    expect(resolveAblyKey({ apiKey: KEY })).toEqual({
      key: KEY,
      keyName: 'appId.keyId',
      keySecret: 'keySecret',
    })
  })

  it('reads ABLY_API_KEY on each call and trims it', () => {
    vi.stubEnv('ABLY_API_KEY', `  ${KEY}\n`)
    expect(resolveAblyKey().key).toBe(KEY)
    vi.stubEnv('ABLY_API_KEY', 'other.key:secret2')
    expect(resolveAblyKey().keyName).toBe('other.key')
  })

  it('prefers config.apiKey over ABLY_API_KEY', () => {
    vi.stubEnv('ABLY_API_KEY', 'env.key:envSecret')
    expect(resolveAblyKey({ apiKey: KEY }).keyName).toBe('appId.keyId')
  })

  it('throws the tagged config.notConfigured error naming ABLY_API_KEY when no key is set', () => {
    const error = (() => {
      try {
        resolveAblyKey()
      } catch (thrown) {
        return thrown
      }
      return undefined
    })()
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect(error instanceof Error ? error.message : '').toContain('ABLY_API_KEY')
  })

  it('treats a blank key as missing', () => {
    vi.stubEnv('ABLY_API_KEY', '   ')
    expect(() => resolveAblyKey()).toThrow(/ABLY_API_KEY is not set/)
  })

  it('rejects a value that is not an Ably key without repeating it', () => {
    for (const apiKey of [
      'no-colon-here',
      'appIdOnly:secret',
      'app/id.key:secret',
      'appId.keyId:',
    ]) {
      let message = ''
      try {
        resolveAblyKey({ apiKey })
      } catch (error) {
        message = error instanceof Error ? error.message : ''
      }
      expect(message).toContain('ABLY_API_KEY is not an Ably API key')
      expect(message).not.toContain(apiKey)
    }
  })
})

describe('ablyRequest', () => {
  it('sends HTTP Basic auth with the whole key, the API version and JSON accept headers', async () => {
    vi.stubEnv('ABLY_API_KEY', KEY)
    fetchMock.mockResolvedValueOnce(jsonResponse([{ id: 'm1' }]))

    const response = await ablyRequest(undefined, {
      operation: 'getHistory',
      method: 'GET',
      path: '/channels/chat/messages',
      query: { limit: 10, start: undefined, direction: 'forwards' },
      auth: 'basic',
    })

    expect(response).toEqual({ status: 200, body: [{ id: 'm1' }] })
    const { url, init, headers } = request()
    expect(url).toBe(`${ABLY_DEFAULT_BASE_URL}/channels/chat/messages?limit=10&direction=forwards`)
    expect(init.method).toBe('GET')
    expect(init.redirect).toBe('error')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(init.body).toBeUndefined()
    expect(headers.get('authorization')).toBe(BASIC)
    expect(headers.get('x-ably-version')).toBe(ABLY_API_VERSION)
    expect(headers.get('accept')).toBe('application/json')
    expect(headers.has('content-type')).toBe(false)
  })

  it('sends a JSON body with a JSON content type', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ channel: 'chat' }, 201))

    await ablyRequest(
      { apiKey: KEY },
      {
        operation: 'broadcast',
        method: 'POST',
        path: '/channels/chat/messages',
        body: { name: 'e' },
        auth: 'basic',
      },
    )

    const { init, headers } = request()
    expect(init.method).toBe('POST')
    expect(headers.get('content-type')).toBe('application/json')
    expect(JSON.parse(String(init.body))).toEqual({ name: 'e' })
  })

  it('sends no credentials (and needs no key) for auth none', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ token: 't' }))

    await ablyRequest(undefined, {
      operation: 'requestToken',
      method: 'POST',
      path: '/keys/appId.keyId/requestToken',
      body: {},
      auth: 'none',
    })

    expect(request().headers.has('authorization')).toBe(false)
  })

  it('honors ABLY_BASE_URL read on each call, trimming trailing slashes', async () => {
    vi.stubEnv('ABLY_BASE_URL', 'http://localhost:8080//')
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({})))

    await ablyRequest(
      { apiKey: KEY },
      { operation: 'op', method: 'GET', path: '/time', auth: 'basic' },
    )
    expect(request().url).toBe('http://localhost:8080/time')

    vi.stubEnv('ABLY_BASE_URL', 'https://eu.example.test')
    await ablyRequest(
      { apiKey: KEY },
      { operation: 'op', method: 'GET', path: '/time', auth: 'basic' },
    )
    expect(request().url).toBe('https://eu.example.test/time')
  })

  it('prefers config.baseUrl over ABLY_BASE_URL', async () => {
    vi.stubEnv('ABLY_BASE_URL', 'http://env.example.test')
    fetchMock.mockResolvedValueOnce(jsonResponse({}))

    await ablyRequest(
      { apiKey: KEY, baseUrl: 'https://config.example.test/' },
      { operation: 'op', method: 'GET', path: '/time', auth: 'basic' },
    )

    expect(request().url).toBe('https://config.example.test/time')
  })

  it('aborts after requestTimeoutMs (default 30 s)', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({})))

    await ablyRequest(
      { apiKey: KEY },
      { operation: 'op', method: 'GET', path: '/a', auth: 'basic' },
    )
    await ablyRequest(
      { apiKey: KEY, requestTimeoutMs: 1234 },
      { operation: 'op', method: 'GET', path: '/b', auth: 'basic' },
    )

    expect(timeout.mock.calls).toEqual([[ABLY_DEFAULT_REQUEST_TIMEOUT_MS], [1234]])
  })

  it('returns an undefined body for an empty or non-JSON success response', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 201 }))
    fetchMock.mockResolvedValueOnce(new Response('<html>ok</html>', { status: 200 }))

    const empty = await ablyRequest(
      { apiKey: KEY },
      { operation: 'op', method: 'POST', path: '/a', auth: 'basic' },
    )
    const html = await ablyRequest(
      { apiKey: KEY },
      { operation: 'op', method: 'GET', path: '/b', auth: 'basic' },
    )

    expect(empty).toEqual({ status: 201, body: undefined })
    expect(html).toEqual({ status: 200, body: undefined })
  })

  it('throws AblyApiError with status, code and body for an Ably error response, and tracks it', async () => {
    const errorBody = {
      code: 40160,
      statusCode: 401,
      message: 'Channel denied access based on given capability',
      href: 'https://help.ably.io/error/40160',
    }
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: errorBody }, 401))

    const error = await rejection(
      ablyRequest(
        { apiKey: KEY },
        { operation: 'broadcast', method: 'POST', path: '/x', body: {}, auth: 'basic' },
      ),
    )

    expect(error).toBeInstanceOf(AblyApiError)
    expect(error).toMatchObject({ name: 'AblyApiError', status: 401, code: 40160, body: errorBody })
    expect(error instanceof Error ? error.message : '').toBe(
      'Ably API error 401 (40160): Channel denied access based on given capability',
    )
    // Not tagged: the API middleware must answer its generic 500, not Ably's status.
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
    expect(mockTrackBondFailure).toHaveBeenCalledTimes(1)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'realtime-ably',
      operation: 'broadcast',
      error: { name: 'AblyHttp401' },
    })
  })

  it('falls back to the X-Ably-ErrorCode / X-Ably-ErrorMessage headers', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('<html>gateway</html>', {
        status: 403,
        headers: { 'X-Ably-ErrorCode': '40300', 'X-Ably-ErrorMessage': 'Forbidden by header' },
      }),
    )

    const error = await rejection(
      ablyRequest({ apiKey: KEY }, { operation: 'op', method: 'GET', path: '/x', auth: 'basic' }),
    )

    expect(error).toMatchObject({
      status: 403,
      code: 40300,
      body: { code: 40300, message: 'Forbidden by header' },
    })
  })

  it('uses the raw text, or "no response body", when the error carries no detail', async () => {
    fetchMock.mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }))
    fetchMock.mockResolvedValueOnce(new Response('', { status: 500 }))

    const gateway = await rejection(
      ablyRequest({ apiKey: KEY }, { operation: 'op', method: 'GET', path: '/x', auth: 'basic' }),
    )
    const empty = await rejection(
      ablyRequest({ apiKey: KEY }, { operation: 'op', method: 'GET', path: '/x', auth: 'basic' }),
    )

    expect(gateway).toMatchObject({
      status: 502,
      code: undefined,
      body: undefined,
      message: 'Ably API error 502: Bad Gateway',
    })
    expect(empty).toMatchObject({ message: 'Ably API error 500: no response body' })
  })

  it('reports a missing key as AblyNotConfigured without calling fetch', async () => {
    const error = await rejection(
      ablyRequest(undefined, {
        operation: 'broadcast',
        method: 'POST',
        path: '/x',
        body: {},
        auth: 'basic',
      }),
    )

    expect(error).toMatchObject({ errorKey: 'config.notConfigured', statusCode: 503 })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'realtime-ably',
      operation: 'broadcast',
      error: { name: 'AblyNotConfigured' },
    })
  })

  it('reports a timeout as AblyTimeout and a network failure as AblyError', async () => {
    fetchMock.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'))

    await expect(
      ablyRequest(
        { apiKey: KEY },
        { operation: 'getPresence', method: 'GET', path: '/x', auth: 'basic' },
      ),
    ).rejects.toThrow('The operation timed out.')
    await expect(
      ablyRequest(
        { apiKey: KEY },
        { operation: 'getPresence', method: 'GET', path: '/x', auth: 'basic' },
      ),
    ).rejects.toThrow('fetch failed')

    expect(mockTrackBondFailure.mock.calls).toEqual([
      [{ bond: 'realtime-ably', operation: 'getPresence', error: { name: 'AblyTimeout' } }],
      [{ bond: 'realtime-ably', operation: 'getPresence', error: { name: 'AblyError' } }],
    ])
  })

  it('never records the key or the error message in telemetry', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: { code: 40101, message: `bad key ${KEY}` } }, 401),
    )

    await rejection(
      ablyRequest({ apiKey: KEY }, { operation: 'op', method: 'GET', path: '/x', auth: 'basic' }),
    )

    expect(JSON.stringify(mockTrackBondFailure.mock.calls)).not.toContain('keySecret')
  })
})

describe('ablyList', () => {
  it('follows relative rel="next" links until the last page', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse([1, 2], 200, {
          Link: '<./messages?limit=2&page=2>; rel="next", <./messages?limit=2>; rel="first"',
        }),
      )
      .mockResolvedValueOnce(jsonResponse([3]))

    const result = await ablyList(
      { apiKey: KEY },
      {
        operation: 'op',
        method: 'GET',
        path: '/channels/chat/messages',
        query: { limit: 2 },
        auth: 'basic',
      },
      5,
    )

    expect(result).toEqual({ items: [1, 2, 3], truncated: false })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(request(1).url).toBe(`${ABLY_DEFAULT_BASE_URL}/channels/chat/messages?limit=2&page=2`)
    expect(request(1).headers.get('authorization')).toBe(BASIC)
  })

  it('stops after maxPages pages and reports that more were left', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse(['item'], 200, { Link: '<./presence?page=next>; rel=next' })),
    )

    const result = await ablyList(
      { apiKey: KEY },
      { operation: 'op', method: 'GET', path: '/channels/chat/presence', auth: 'basic' },
      3,
    )

    expect(result).toEqual({ items: ['item', 'item', 'item'], truncated: true })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('refuses a next link to another origin (it would carry the key there)', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse([1], 200, { Link: '<https://evil.example.test/steal>; rel="next"' }),
    )

    await expect(
      ablyList(
        { apiKey: KEY },
        { operation: 'getPresence', method: 'GET', path: '/x', auth: 'basic' },
        5,
      ),
    ).rejects.toThrow('pagination link to another origin')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'realtime-ably',
      operation: 'getPresence',
      error: { name: 'AblyError' },
    })
  })

  it('throws (and tracks once) when a page is not a JSON array', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ not: 'an array' }))

    await expect(
      ablyList(
        { apiKey: KEY },
        { operation: 'getHistory', method: 'GET', path: '/x', auth: 'basic' },
        1,
      ),
    ).rejects.toThrow('not a JSON array')
    expect(mockTrackBondFailure).toHaveBeenCalledTimes(1)
  })
})

describe('trackAblyOperation', () => {
  it('returns what the work resolves to without tracking anything', async () => {
    await expect(trackAblyOperation('op', () => Promise.resolve(7))).resolves.toBe(7)
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })

  it('tracks and rethrows a non-object rejection as AblyError', async () => {
    await expect(trackAblyOperation('op', () => Promise.reject('plain string'))).rejects.toBe(
      'plain string',
    )
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'realtime-ably',
      operation: 'op',
      error: { name: 'AblyError' },
    })
  })

  it('names an AbortError a timeout', async () => {
    await rejection(
      trackAblyOperation('op', () => Promise.reject(new DOMException('aborted', 'AbortError'))),
    )
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'realtime-ably',
      operation: 'op',
      error: { name: 'AblyTimeout' },
    })
  })
})

describe('parseAblyJson / isAblyRecord', () => {
  it('parses JSON and tolerates empty or invalid text', () => {
    expect(parseAblyJson('{"a":1}')).toEqual({ a: 1 })
    expect(parseAblyJson('')).toBeUndefined()
    expect(parseAblyJson('<html>')).toBeUndefined()
  })

  it('accepts only plain JSON objects', () => {
    expect(isAblyRecord({})).toBe(true)
    expect(isAblyRecord([])).toBe(false)
    expect(isAblyRecord(null)).toBe(false)
    expect(isAblyRecord('x')).toBe(false)
  })
})
