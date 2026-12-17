import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import {
  executePipeline,
  resolveEndpoint,
  toHttpUrl,
  TURSO_DEFAULT_TIMEOUT_MS,
  TURSO_PIPELINE_PATH,
  type TursoEndpoint,
} from '../client.js'
import { TursoApiError, TursoNetworkError, TursoProtocolError } from '../errors.js'
import type { HranaPipelineRequest } from '../types.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch = vi.fn<typeof fetch>()

const ENV_KEYS = ['TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', 'TURSO_BASE_URL'] as const
const savedEnv: Record<string, string | undefined> = {}

const endpoint: TursoEndpoint = {
  pipelineUrl: 'https://db-org.turso.io/v2/pipeline',
  authToken: 'tok_secret',
  timeoutMs: 5_000,
}

const request: HranaPipelineRequest = {
  baton: null,
  requests: [
    {
      type: 'execute',
      stmt: { sql: 'SELECT ?', args: [{ type: 'integer', value: '1' }], want_rows: true },
    },
    { type: 'close' },
  ],
}

const okBody = {
  baton: null,
  base_url: null,
  results: [
    {
      type: 'ok',
      response: {
        type: 'execute',
        result: {
          cols: [{ name: '?', decltype: null }],
          rows: [[{ type: 'integer', value: '1' }]],
          affected_row_count: 0,
          last_insert_rowid: null,
        },
      },
    },
    { type: 'ok', response: { type: 'close' } },
  ],
}

const respond = (status: number, body: unknown): Response =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(() => {
  vi.unstubAllGlobals()
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

describe('toHttpUrl', () => {
  it.each([
    ['libsql://my-db-my-org.turso.io', 'https://my-db-my-org.turso.io'],
    ['libsql://my-db-my-org.turso.io/', 'https://my-db-my-org.turso.io'],
    ['  libsql://db.turso.io  ', 'https://db.turso.io'],
    ['libsql://localhost:8080?tls=0', 'http://localhost:8080'],
    ['libsql://db.turso.io?authToken=secret', 'https://db.turso.io'],
    ['wss://db.turso.io', 'https://db.turso.io'],
    ['ws://127.0.0.1:8080', 'http://127.0.0.1:8080'],
    ['https://db.turso.io', 'https://db.turso.io'],
    ['http://127.0.0.1:8080/', 'http://127.0.0.1:8080'],
    ['https://proxy.example.com/turso/', 'https://proxy.example.com/turso'],
    ['libsql://' + 'user:pass' + '@db.turso.io', 'https://db.turso.io'],
  ])('converts %s to %s', (input, expected) => {
    expect(toHttpUrl(input)).toBe(expected)
  })

  it('refuses an unparseable URL without echoing it (it may embed a token)', () => {
    expect(() => toHttpUrl('not a url ?authToken=secret')).toThrow(/not a valid URL/)
    expect(() => toHttpUrl('not a url ?authToken=secret')).not.toThrow(/secret/)
  })

  it('refuses another scheme', () => {
    expect(() => toHttpUrl('postgres://db.example.com/app')).toThrow(
      /libsql:\/\/, https:\/\/ or http:\/\//,
    )
  })
})

describe('resolveEndpoint', () => {
  it('reads TURSO_DATABASE_URL and TURSO_AUTH_TOKEN', () => {
    process.env.TURSO_DATABASE_URL = 'libsql://db-org.turso.io'
    process.env.TURSO_AUTH_TOKEN = 'tok'
    expect(resolveEndpoint()).toEqual({
      pipelineUrl: `https://db-org.turso.io${TURSO_PIPELINE_PATH}`,
      authToken: 'tok',
      timeoutMs: TURSO_DEFAULT_TIMEOUT_MS,
    })
  })

  it('reads the environment on every call, never once at import', () => {
    expect(() => resolveEndpoint()).toThrow(/TURSO_DATABASE_URL is not set/)
    process.env.TURSO_DATABASE_URL = 'libsql://late.turso.io'
    process.env.TURSO_AUTH_TOKEN = 'late-token'
    expect(resolveEndpoint().pipelineUrl).toBe('https://late.turso.io/v2/pipeline')
  })

  it('throws the tagged config error when the URL is missing', () => {
    let thrown: unknown
    try {
      resolveEndpoint()
    } catch (error) {
      thrown = error
    }
    expect(thrown).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect(String(thrown)).toContain('turso db show')
  })

  it('throws the tagged config error when the token is missing for a remote host', () => {
    process.env.TURSO_DATABASE_URL = 'libsql://db-org.turso.io'
    let thrown: unknown
    try {
      resolveEndpoint()
    } catch (error) {
      thrown = error
    }
    expect(thrown).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect(String(thrown)).toMatch(/TURSO_AUTH_TOKEN is not set/)
  })

  it.each([
    'http://127.0.0.1:8080',
    'http://localhost:8080',
    'http://[::1]:8080',
    'http://db.localhost',
  ])('needs no token for the loopback server %s', (url) => {
    process.env.TURSO_DATABASE_URL = url
    expect(resolveEndpoint().authToken).toBeUndefined()
  })

  it('lets TURSO_BASE_URL replace the address derived from TURSO_DATABASE_URL', () => {
    process.env.TURSO_DATABASE_URL = 'libsql://db-org.turso.io'
    process.env.TURSO_BASE_URL = 'https://proxy.example.com/'
    process.env.TURSO_AUTH_TOKEN = 'tok'
    expect(resolveEndpoint().pipelineUrl).toBe('https://proxy.example.com/v2/pipeline')
  })

  it('needs no TURSO_DATABASE_URL when TURSO_BASE_URL is set', () => {
    process.env.TURSO_BASE_URL = 'http://127.0.0.1:8080'
    expect(resolveEndpoint().pipelineUrl).toBe('http://127.0.0.1:8080/v2/pipeline')
  })

  it('prefers explicit config over the environment', () => {
    process.env.TURSO_DATABASE_URL = 'libsql://env.turso.io'
    process.env.TURSO_AUTH_TOKEN = 'env-token'
    process.env.TURSO_BASE_URL = 'https://env-proxy.example.com'
    expect(
      resolveEndpoint({ url: 'libsql://config.turso.io', authToken: 'cfg', timeoutMs: 10 }),
    ).toEqual({
      pipelineUrl: 'https://config.turso.io/v2/pipeline',
      authToken: 'cfg',
      timeoutMs: 10,
    })
    expect(
      resolveEndpoint({ baseUrl: 'https://cfg-proxy.example.com', url: 'libsql://x.turso.io' })
        .pipelineUrl,
    ).toBe('https://cfg-proxy.example.com/v2/pipeline')
  })

  it('refuses a timeout that is not a positive number', () => {
    expect(() => resolveEndpoint({ url: 'http://127.0.0.1:8080', timeoutMs: 0 })).toThrow(
      RangeError,
    )
    expect(() => resolveEndpoint({ url: 'http://127.0.0.1:8080', timeoutMs: Number.NaN })).toThrow(
      RangeError,
    )
  })
})

describe('executePipeline', () => {
  it('POSTs the pipeline as JSON with the bearer token, no redirects and a timeout signal', async () => {
    mockFetch.mockResolvedValueOnce(respond(200, okBody))

    const response = await executePipeline(endpoint, request, 'query')

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const [url, init] = mockFetch.mock.calls[0]
    expect(url).toBe('https://db-org.turso.io/v2/pipeline')
    expect(init?.method).toBe('POST')
    expect(init?.redirect).toBe('error')
    expect(init?.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer tok_secret',
    })
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    expect(JSON.parse(String(init?.body))).toEqual(request)
    expect(response.baton).toBeNull()
    expect(response.results).toHaveLength(2)
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('sends no Authorization header when there is no token (loopback server)', async () => {
    mockFetch.mockResolvedValueOnce(respond(200, okBody))
    await executePipeline({ ...endpoint, authToken: undefined }, request, 'query')
    expect(mockFetch.mock.calls[0][1]?.headers).toEqual({ 'Content-Type': 'application/json' })
  })

  it('sends to the stream-specific pipeline URL when given one', async () => {
    mockFetch.mockResolvedValueOnce(respond(200, okBody))
    await executePipeline(endpoint, request, 'query', 'https://replica-3.turso.io/v2/pipeline')
    expect(mockFetch.mock.calls[0][0]).toBe('https://replica-3.turso.io/v2/pipeline')
  })

  it('throws TursoApiError for a 4xx JSON body and reports it, without the status tags the middleware echoes', async () => {
    mockFetch.mockResolvedValueOnce(
      respond(401, { message: 'The JWT is invalid', code: 'AUTH_JWT_INVALID' }),
    )

    const error = await executePipeline(endpoint, request, 'query').catch(
      (thrown: unknown) => thrown,
    )

    expect(error).toBeInstanceOf(TursoApiError)
    expect(error).toMatchObject({
      name: 'TursoApiError',
      status: 401,
      code: 'AUTH_JWT_INVALID',
      body: { message: 'The JWT is invalid', code: 'AUTH_JWT_INVALID' },
      message: 'Turso API error 401 (AUTH_JWT_INVALID): The JWT is invalid',
    })
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'database-turso',
      operation: 'query',
      error: { name: 'TursoHttp401' },
      detail: 'AUTH_JWT_INVALID',
    })
  })

  it('reads a gateway { error } body', async () => {
    mockFetch.mockResolvedValueOnce(respond(403, { error: 'Unauthorized: `The JWT is invalid`' }))
    await expect(executePipeline(endpoint, request, 'begin')).rejects.toThrow(
      'Turso API error 403: Unauthorized: `The JWT is invalid`',
    )
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'database-turso',
      operation: 'begin',
      error: { name: 'TursoHttp403' },
    })
  })

  it('throws TursoApiError with the raw text for a 5xx HTML body', async () => {
    mockFetch.mockResolvedValueOnce(respond(502, '<html>Bad Gateway</html>'))
    const error = await executePipeline(endpoint, request, 'query').catch(
      (thrown: unknown) => thrown,
    )
    expect(error).toBeInstanceOf(TursoApiError)
    expect(error).toMatchObject({ status: 502, code: undefined, body: undefined })
    expect(String(error)).toContain('<html>Bad Gateway</html>')
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'TursoHttp502' } }),
    )
  })

  it('says so when an error response has no body', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 500 }))
    await expect(executePipeline(endpoint, request, 'query')).rejects.toThrow(
      'Turso API error 500: no response body',
    )
  })

  it('wraps a network failure in TursoNetworkError naming the host (not the token) and reports it', async () => {
    const cause = new TypeError('fetch failed')
    mockFetch.mockRejectedValueOnce(cause)

    const error = await executePipeline(endpoint, request, 'commit').catch(
      (thrown: unknown) => thrown,
    )

    expect(error).toBeInstanceOf(TursoNetworkError)
    expect(error).toMatchObject({ cause })
    expect(String(error)).toContain('db-org.turso.io')
    expect(String(error)).not.toContain('tok_secret')
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'database-turso',
      operation: 'commit',
      error: { name: 'TursoNetworkError' },
      detail: 'TypeError',
    })
  })

  it('reports a timeout as a network failure', async () => {
    mockFetch.mockRejectedValueOnce(
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    )
    await expect(executePipeline(endpoint, request, 'query')).rejects.toBeInstanceOf(
      TursoNetworkError,
    )
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ detail: 'TimeoutError' }),
    )
  })

  it.each([
    ['a non-JSON 200 body', '<html>login</html>'],
    ['a body without results', { baton: null }],
    ['the wrong number of results', { ...okBody, results: okBody.results.slice(0, 1) }],
    ['a non-string baton', { ...okBody, baton: 7 }],
    ['a non-http base_url', { ...okBody, base_url: 'ftp://elsewhere' }],
    ['a malformed base_url', { ...okBody, base_url: 'https://' }],
    [
      'a base_url with embedded credentials',
      { ...okBody, base_url: 'https://' + 'u:p' + '@r1.turso.io' },
    ],
    ['an https-to-http downgrade base_url', { ...okBody, base_url: 'http://r1.turso.io' }],
    ['an unknown result type', { ...okBody, results: [{ type: 'weird' }, okBody.results[1]] }],
    [
      'an error result with no message',
      { ...okBody, results: [{ type: 'error', error: {} }, okBody.results[1]] },
    ],
    [
      'a statement result without cols',
      {
        ...okBody,
        results: [
          { type: 'ok', response: { type: 'execute', result: { rows: [] } } },
          okBody.results[1],
        ],
      },
    ],
    [
      'an execute request answered with a close response',
      { ...okBody, results: [okBody.results[1], okBody.results[1]] },
    ],
  ])('throws TursoProtocolError for %s and reports it', async (_label, body) => {
    mockFetch.mockResolvedValueOnce(respond(200, body))
    await expect(executePipeline(endpoint, request, 'query')).rejects.toBeInstanceOf(
      TursoProtocolError,
    )
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'database-turso',
      operation: 'query',
      error: { name: 'TursoProtocolError' },
    })
  })

  it('accepts a missing baton/base_url as null and a sticky base_url', async () => {
    mockFetch.mockResolvedValueOnce(respond(200, { results: okBody.results }))
    expect(await executePipeline(endpoint, request, 'query')).toMatchObject({
      baton: null,
      base_url: null,
    })
    mockFetch.mockResolvedValueOnce(
      respond(200, { ...okBody, baton: 'b1', base_url: 'https://r1.turso.io' }),
    )
    expect(await executePipeline(endpoint, request, 'query')).toMatchObject({
      baton: 'b1',
      base_url: 'https://r1.turso.io',
    })
  })
})
