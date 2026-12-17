/**
 * Tests for the Connect HTTP client: connection settings, the fetch wrapper
 * (redirect refusal, timeout, redaction) and the response parsers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  connectRequest,
  type OnePasswordConnection,
  parseItem,
  parseItemSummaries,
  parseVaults,
  resolveConnection,
} from '../client.js'
import { ONEPASSWORD_CONNECT_API_PATH, ONEPASSWORD_CONNECT_TIMEOUT_MS } from '../constants.js'
import {
  OnePasswordApiError,
  OnePasswordConfigError,
  OnePasswordNetworkError,
  OnePasswordResponseError,
} from '../errors.js'

const ENV_KEYS = ['OP_CONNECT_HOST', 'OP_CONNECT_BASE_URL', 'OP_CONNECT_TOKEN', 'OP_CONNECT_VAULT']
const savedEnv: Record<string, string | undefined> = {}
const mockFetch = vi.fn()

const connection: OnePasswordConnection = {
  baseUrl: 'http://op.test:8080/v1',
  token: 'op-token-123',
  vault: 'Production',
}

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
  vi.restoreAllMocks()
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

describe('resolveConnection', () => {
  beforeEach(() => {
    process.env.OP_CONNECT_TOKEN = 'op-token-123'
    process.env.OP_CONNECT_VAULT = 'Production'
  })

  it('appends the API path to OP_CONNECT_HOST', () => {
    process.env.OP_CONNECT_HOST = 'http://localhost:8080'
    expect(ONEPASSWORD_CONNECT_API_PATH).toBe('/v1')
    expect(resolveConnection({})).toEqual({
      baseUrl: 'http://localhost:8080/v1',
      token: 'op-token-123',
      vault: 'Production',
    })
  })

  it('trims settings and tolerates trailing slashes and a trailing /v1 on the host', () => {
    process.env.OP_CONNECT_HOST = '  https://connect.example.com/op/v1/  '
    process.env.OP_CONNECT_TOKEN = ' op-token-123\n'
    process.env.OP_CONNECT_VAULT = ' Production '
    expect(resolveConnection({})).toEqual({
      baseUrl: 'https://connect.example.com/op/v1',
      token: 'op-token-123',
      vault: 'Production',
    })
  })

  it('uses OP_CONNECT_BASE_URL verbatim, ahead of OP_CONNECT_HOST', () => {
    process.env.OP_CONNECT_HOST = 'http://ignored:8080'
    process.env.OP_CONNECT_BASE_URL = 'https://proxy.example.com/connect/api/'
    expect(resolveConnection({}).baseUrl).toBe('https://proxy.example.com/connect/api')
  })

  it('lets explicit options win over the environment', () => {
    process.env.OP_CONNECT_BASE_URL = 'https://env.example.com/v1'
    expect(
      resolveConnection({ host: 'http://option-host:9000', token: 'opt-token', vault: 'Staging' }),
    ).toEqual({ baseUrl: 'http://option-host:9000/v1', token: 'opt-token', vault: 'Staging' })
    expect(
      resolveConnection({ host: 'http://option-host:9000', baseUrl: 'https://base.example.com/x' })
        .baseUrl,
    ).toBe('https://base.example.com/x')
  })

  it.each([
    ['OP_CONNECT_HOST', {}],
    ['OP_CONNECT_TOKEN', { OP_CONNECT_HOST: 'http://localhost:8080', OP_CONNECT_TOKEN: '' }],
    ['OP_CONNECT_VAULT', { OP_CONNECT_HOST: 'http://localhost:8080', OP_CONNECT_VAULT: '   ' }],
  ])('throws configNotConfiguredError when %s is missing', (key, env) => {
    for (const [name, value] of Object.entries(env)) process.env[name] = value
    let thrown: unknown
    try {
      resolveConnection({})
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect(thrown).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((thrown as Error).message).toContain(
      `${key} is not set — 1Password secrets is disabled.`,
    )
    expect((thrown as Error).message).toContain('developer.1password.com')
  })

  it.each([
    ['localhost:8080', 'must be an http(s) URL'],
    ['not a url', 'must be an http(s) URL'],
    ['ftp://connect.example.com', 'must be an http(s) URL'],
    ['http://' + 'user:hunter2' + '@connect.example.com', 'must not contain credentials'],
    ['http://connect.example.com?token=abc', 'must not contain a query string'],
  ])('rejects the unusable host %s without quoting it', (host, problem) => {
    process.env.OP_CONNECT_HOST = host
    let thrown: unknown
    try {
      resolveConnection({})
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(OnePasswordConfigError)
    expect((thrown as OnePasswordConfigError).key).toBe('OP_CONNECT_HOST')
    expect((thrown as Error).message).toContain(problem)
    expect((thrown as Error).message).not.toContain('hunter2')
    expect((thrown as Error).message).not.toContain('token=abc')
  })

  it('names OP_CONNECT_BASE_URL when the base URL is the unusable setting', () => {
    process.env.OP_CONNECT_BASE_URL = 'connect.example.com/v1'
    expect(() => resolveConnection({})).toThrow(/^OP_CONNECT_BASE_URL must be an http\(s\) URL/)
  })

  it('rejects a token with inner whitespace or non-ASCII characters without quoting it', () => {
    process.env.OP_CONNECT_HOST = 'http://localhost:8080'
    for (const token of ['op token', 'op\ttoken', `op-tok${String.fromCodePoint(0xe9)}n`]) {
      process.env.OP_CONNECT_TOKEN = token
      expect(() => resolveConnection({})).toThrow(OnePasswordConfigError)
      try {
        resolveConnection({})
      } catch (error) {
        expect((error as Error).message).toMatch(/^OP_CONNECT_TOKEN is malformed/)
        expect((error as Error).message).not.toContain(token)
      }
    }
  })
})

describe('connectRequest', () => {
  it('sends an authenticated GET that refuses redirects and has a deadline', async () => {
    const signal = new AbortController().signal
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(signal)
    mockFetch.mockResolvedValueOnce(Response.json([{ id: 'v1', name: 'Production' }]))

    const body = await connectRequest(connection, '/vaults')

    expect(body).toEqual([{ id: 'v1', name: 'Production' }])
    expect(timeout).toHaveBeenCalledWith(ONEPASSWORD_CONNECT_TIMEOUT_MS)
    expect(ONEPASSWORD_CONNECT_TIMEOUT_MS).toBe(10_000)
    const [url, init] = mockFetch.mock.calls[0]
    expect(url).toBe('http://op.test:8080/v1/vaults')
    expect(init).toEqual({
      method: 'GET',
      redirect: 'error',
      signal,
      headers: { Authorization: 'Bearer op-token-123', Accept: 'application/json' },
    })
  })

  it('sends a JSON body with a Content-Type header', async () => {
    mockFetch.mockResolvedValueOnce(Response.json({ id: 'itm' }))
    await connectRequest(connection, '/vaults/v1/items', { method: 'POST', body: { title: 'K' } })
    const [, init] = mockFetch.mock.calls[0]
    expect(init.method).toBe('POST')
    expect(init.body).toBe('{"title":"K"}')
    expect(init.headers['Content-Type']).toBe('application/json')
  })

  it('returns undefined for an empty success body (204)', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await expect(connectRequest(connection, '/x', { method: 'DELETE' })).resolves.toBeUndefined()
  })

  it('throws OnePasswordApiError with Connect status, code and body — untagged for middleware', async () => {
    mockFetch.mockResolvedValueOnce(
      Response.json({ status: 401, message: 'Invalid token signature' }, { status: 401 }),
    )
    let thrown: unknown
    try {
      await connectRequest(connection, '/vaults')
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(OnePasswordApiError)
    const error = thrown as OnePasswordApiError
    expect(error.name).toBe('OnePasswordApiError')
    expect(error.message).toBe('1Password Connect API error 401: Invalid token signature')
    expect(error.status).toBe(401)
    expect(error.code).toBe('invalid_token')
    expect(error.body).toEqual({ status: 401, message: 'Invalid token signature' })
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
  })

  it('redacts the token and sensitive values from upstream error text', async () => {
    mockFetch.mockResolvedValueOnce(
      Response.json(
        { status: 400, message: 'bad value s3cr3t-value for token op-token-123' },
        { status: 400 },
      ),
    )
    const error = await connectRequest(connection, '/vaults/v/items', {
      method: 'POST',
      body: { value: 's3cr3t-value' },
      sensitive: ['s3cr3t-value'],
    }).catch((caught: unknown) => caught as OnePasswordApiError)
    expect(error.message).toBe(
      '1Password Connect API error 400: bad value [redacted] for token [redacted]',
    )
    expect(JSON.stringify(error.body)).not.toMatch(/s3cr3t|op-token/)
  })

  it('quotes at most 200 characters of a non-JSON error body', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(`<html>${'x'.repeat(500)}</html>`, { status: 502 }),
    )
    const error = await connectRequest(connection, '/vaults').catch(
      (caught: unknown) => caught as OnePasswordApiError,
    )
    expect(error.body).toBeUndefined()
    expect(error.code).toBe('server_error')
    expect(error.message).toBe(`1Password Connect API error 502: <html>${'x'.repeat(194)}`)
  })

  it('reports an empty error body plainly', async () => {
    mockFetch.mockResolvedValueOnce(new Response('', { status: 404 }))
    await expect(connectRequest(connection, '/vaults')).rejects.toThrow(
      '1Password Connect API error 404: no response body',
    )
  })

  it.each([
    [400, 'bad_request'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [409, 'conflict'],
    [413, 'payload_too_large'],
    [429, 'rate_limited'],
    [503, 'server_error'],
    [418, 'http_418'],
  ])('classifies HTTP %i as %s', (status, code) => {
    expect(new OnePasswordApiError(status, undefined, '').code).toBe(code)
  })

  it('throws OnePasswordNetworkError with only a system error code, never the fetch message', async () => {
    mockFetch.mockRejectedValueOnce(
      new TypeError('fetch failed: header Bearer op-token-123', {
        cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8080'), {
          code: 'ECONNREFUSED',
        }),
      }),
    )
    const error = await connectRequest(connection, '/vaults').catch(
      (caught: unknown) => caught as OnePasswordNetworkError,
    )
    expect(error).toBeInstanceOf(OnePasswordNetworkError)
    expect(error.message).toBe('1Password Connect request failed (ECONNREFUSED).')
    expect(error.reason).toBe('ECONNREFUSED')
    expect(error.cause).toBeUndefined()
  })

  it('names a timeout and a refused redirect', async () => {
    mockFetch.mockRejectedValueOnce(new DOMException('signal timed out', 'TimeoutError'))
    await expect(connectRequest(connection, '/vaults')).rejects.toThrow(
      '1Password Connect request failed (TimeoutError).',
    )
    mockFetch.mockRejectedValueOnce(
      new TypeError('fetch failed', { cause: new Error('unexpected redirect') }),
    )
    await expect(connectRequest(connection, '/vaults')).rejects.toThrow(
      '1Password Connect request failed (redirect refused).',
    )
  })

  it('omits a reason that is not a plain system code', async () => {
    mockFetch.mockRejectedValueOnce(
      new TypeError('fetch failed', { cause: { code: 'Bearer op-token-123' } }),
    )
    await expect(connectRequest(connection, '/vaults')).rejects.toThrow(
      /^1Password Connect request failed\.$/,
    )
    mockFetch.mockRejectedValueOnce('boom')
    await expect(connectRequest(connection, '/vaults')).rejects.toThrow(
      /^1Password Connect request failed\.$/,
    )
  })

  it('treats a failure while reading the body as a network failure', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: () => Promise.reject(new DOMException('aborted', 'AbortError')),
    })
    await expect(connectRequest(connection, '/vaults')).rejects.toThrow(
      '1Password Connect request failed (AbortError).',
    )
  })

  it('rejects a non-JSON success body without quoting it', async () => {
    mockFetch.mockResolvedValueOnce(new Response('password=hunter2', { status: 200 }))
    const error = await connectRequest(connection, '/vaults').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(OnePasswordResponseError)
    expect((error as Error).message).toBe('1Password Connect returned an invalid JSON body.')
  })
})

describe('parsers', () => {
  it('parses vaults and rejects malformed lists', () => {
    expect(parseVaults([{ id: 'a', name: 'A', extra: 1 }])).toEqual([{ id: 'a', name: 'A' }])
    expect(() => parseVaults({ id: 'a' })).toThrow(OnePasswordResponseError)
    expect(() => parseVaults([{ id: 'a' }])).toThrow('invalid vault list')
  })

  it('parses item summaries, keeping category and state', () => {
    expect(
      parseItemSummaries([
        { id: 'i', title: 'K', category: 'PASSWORD', state: 'ARCHIVED', vault: { id: 'v' } },
        { id: 'j', title: 'L', category: 7 },
      ]),
    ).toEqual([
      { id: 'i', title: 'K', category: 'PASSWORD', state: 'ARCHIVED' },
      { id: 'j', title: 'L', category: undefined, state: undefined },
    ])
    expect(() => parseItemSummaries(null)).toThrow('invalid item list')
    expect(() => parseItemSummaries([{ id: 'i' }])).toThrow('invalid item list')
  })

  it('parses a full item and its fields', () => {
    expect(
      parseItem({
        id: 'i',
        title: 'K',
        fields: [
          { id: 'password', label: 'password', value: 'v', type: 'CONCEALED', purpose: 'PASSWORD' },
          { id: 'empty', section: { id: 's' } },
        ],
      }),
    ).toEqual({
      id: 'i',
      title: 'K',
      category: undefined,
      state: undefined,
      fields: [
        { id: 'password', label: 'password', value: 'v', type: 'CONCEALED', purpose: 'PASSWORD' },
        { id: 'empty', label: undefined, value: undefined, type: undefined, purpose: undefined },
      ],
    })
    expect(parseItem({ id: 'i', title: 'K' }).fields).toEqual([])
  })

  it('rejects malformed items without quoting field values', () => {
    expect(() => parseItem({ id: 'i', title: 'K', fields: {} })).toThrow('invalid item')
    expect(() => parseItem({ id: 'i', title: 'K', fields: [{ label: 'x' }] })).toThrow(
      'invalid item',
    )
    let message = ''
    try {
      parseItem({ id: 'i', title: 'K', fields: [{ id: 'f', value: { secret: 'hunter2' } }] })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toBe('1Password Connect returned an invalid item.')
  })
})
