/**
 * MCP Streamable HTTP transport conformance (`handleHttpRequest`): HTTP
 * methods, media types, bodies, batches, Origin checks, CORS, the
 * `authenticate` hook and failure telemetry.
 *
 * @module
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  type AnalyticsEvent,
  type AnalyticsProvider,
  resetBondFailureThrottleForTests,
  setProvider as setAnalyticsProvider,
} from '@molecule/api-analytics'
import type { McpHttpRequest, McpProvider, McpRequestContext } from '@molecule/api-mcp'

import { MCP_ERROR_CODES } from '../protocol.js'
import { createProvider } from '../provider.js'
import {
  bodyOf,
  CLIENT_HEADERS,
  errorOf,
  initializeRequest,
  post,
  postRequest,
  request,
  resultOf,
} from './helpers.js'

const tracked: AnalyticsEvent[] = []
const analytics: AnalyticsProvider = {
  identify: async () => undefined,
  track: async (event) => {
    tracked.push(event)
  },
  page: async () => undefined,
}

let mcp: McpProvider

beforeAll(() => {
  setAnalyticsProvider(analytics)
})

beforeEach(() => {
  tracked.length = 0
  resetBondFailureThrottleForTests()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  mcp = createProvider()
  mcp.registerTool({
    name: 'whoami',
    description: 'Says who is calling.',
    inputSchema: { type: 'object' },
    handler: (_args, ctx) => ({
      content: [{ type: 'text', text: ctx.userId ?? 'anonymous' }],
      structuredContent: { userId: ctx.userId ?? null, tenantId: ctx.tenantId ?? null },
    }),
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('POST with a single message', () => {
  it('answers a request with 200 and a JSON body', async () => {
    const response = await post(mcp, initializeRequest())

    expect(response.status).toBe(200)
    expect(response.headers['Content-Type']).toBe('application/json')
    expect(resultOf(bodyOf(response)).serverInfo).toEqual({
      name: 'molecule-mcp-server',
      version: '1.0.0',
    })
  })

  it('sets no Mcp-Session-Id when sessions are off', async () => {
    const response = await post(mcp, initializeRequest())

    expect(response.headers).not.toHaveProperty('Mcp-Session-Id')
  })

  it('accepts a body a JSON parser already produced', async () => {
    const response = await mcp.handleHttpRequest({
      method: 'POST',
      headers: CLIENT_HEADERS,
      body: request('ping', undefined, 'parsed'),
    })

    expect(bodyOf(response)).toEqual({ jsonrpc: '2.0', id: 'parsed', result: {} })
  })

  it('accepts the body as raw bytes', async () => {
    const response = await mcp.handleHttpRequest({
      method: 'POST',
      headers: CLIENT_HEADERS,
      body: Buffer.from(JSON.stringify(request('ping', undefined, 'bytes')), 'utf8'),
    })

    expect(bodyOf(response)).toEqual({ jsonrpc: '2.0', id: 'bytes', result: {} })
  })

  it('matches the method and header names in any case, and joins repeated headers', async () => {
    const response = await mcp.handleHttpRequest({
      method: 'post',
      headers: {
        'Content-Type': 'Application/JSON; charset=utf-8',
        Accept: ['text/event-stream', 'application/json'],
      },
      body: JSON.stringify(request('ping')),
    })

    expect(response.status).toBe(200)
  })

  it('answers a notification with 202 and no body', async () => {
    const response = await post(mcp, { jsonrpc: '2.0', method: 'notifications/initialized' })

    expect(response).toEqual({ status: 202, headers: {} })
  })

  it('answers a client response with 202 and no body', async () => {
    const response = await post(mcp, { jsonrpc: '2.0', id: 'srv-1', result: {} })

    expect(response.status).toBe(202)
    expect(response.body).toBeUndefined()
  })

  it('answers a JSON-RPC method error with 200', async () => {
    const response = await post(mcp, request('no/such/method'))

    expect(response.status).toBe(200)
    expect(errorOf(bodyOf(response)).code).toBe(MCP_ERROR_CODES.methodNotFound)
  })

  it('answers an invalid single message with 400 and -32600', async () => {
    const response = await post(mcp, { jsonrpc: '2.0', id: 1 })

    expect(response.status).toBe(400)
    expect(errorOf(bodyOf(response)).code).toBe(MCP_ERROR_CODES.invalidRequest)
  })

  it('passes the route context and the request headers to handlers', async () => {
    const response = await post(
      mcp,
      request('tools/call', { name: 'whoami' }),
      { 'X-Trace': 'abc' },
      { userId: 'route-user', tenantId: 'org-2' },
    )

    expect(resultOf(bodyOf(response)).structuredContent).toEqual({
      userId: 'route-user',
      tenantId: 'org-2',
    })
  })

  it('gives handlers the lower-cased request headers', async () => {
    let seen: McpRequestContext['headers']
    mcp.registerTool({
      name: 'peek',
      description: 'Records the headers.',
      inputSchema: { type: 'object' },
      handler: (_args, ctx) => {
        seen = ctx.headers
        return { content: [] }
      },
    })

    await post(mcp, request('tools/call', { name: 'peek' }), { 'X-Trace': 'abc' })

    expect(seen).toMatchObject({ 'x-trace': 'abc', 'content-type': 'application/json' })
  })

  it('answers a result JSON cannot encode with -32603 instead of crashing', async () => {
    mcp.registerTool({
      name: 'bigint',
      description: 'Returns a BigInt.',
      inputSchema: { type: 'object' },
      handler: () => ({ content: [], structuredContent: { total: BigInt(10) } }),
    })

    const response = await post(mcp, request('tools/call', { name: 'bigint' }, 'b1'))

    expect(response.status).toBe(200)
    expect(bodyOf(response)).toEqual({
      jsonrpc: '2.0',
      id: 'b1',
      error: {
        code: MCP_ERROR_CODES.internalError,
        message: 'Internal error: the result could not be encoded as JSON.',
      },
    })
  })
})

describe('bodies that cannot be parsed', () => {
  it.each([
    ['malformed JSON', '{"jsonrpc":"2.0",', 'Parse error: the body is not valid JSON.'],
    ['an empty body', '', 'Parse error: the request body is empty.'],
    ['a blank body', '   ', 'Parse error: the request body is empty.'],
  ])('answers %s with 400 and -32700', async (_label, body, message) => {
    const response = await post(mcp, body)

    expect(response.status).toBe(400)
    expect(bodyOf(response)).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: MCP_ERROR_CODES.parseError, message },
    })
  })

  it('answers a missing body with 400 and -32700', async () => {
    const response = await mcp.handleHttpRequest({ method: 'POST', headers: CLIENT_HEADERS })

    expect(response.status).toBe(400)
    expect(errorOf(bodyOf(response))).toEqual({
      code: MCP_ERROR_CODES.parseError,
      message: 'Parse error: the request has no body.',
    })
  })
})

describe('HTTP methods and media types', () => {
  it.each([['GET'], ['PUT'], ['PATCH']])(
    'answers %s with 405 and an Allow header',
    async (method) => {
      const response = await mcp.handleHttpRequest({
        method,
        headers: { accept: 'text/event-stream' },
      })

      expect(response.status).toBe(405)
      expect(response.headers.Allow).toBe('POST, OPTIONS')
      expect(errorOf(bodyOf(response)).code).toBe(MCP_ERROR_CODES.invalidRequest)
    },
  )

  it('answers DELETE with 405 when sessions are off', async () => {
    const response = await mcp.handleHttpRequest({
      method: 'DELETE',
      headers: { 'mcp-session-id': 'whatever' },
    })

    expect(response.status).toBe(405)
    expect(response.headers.Allow).toBe('POST, OPTIONS')
  })

  it.each([
    ['text/plain', 'text/plain'],
    ['form data', 'application/x-www-form-urlencoded'],
    ['a JSON look-alike', 'application/jsonp'],
  ])('answers a %s Content-Type with 415', async (_label, contentType) => {
    const response = await post(mcp, request('ping'), { 'content-type': contentType })

    expect(response.status).toBe(415)
    expect(errorOf(bodyOf(response)).code).toBe(MCP_ERROR_CODES.invalidRequest)
  })

  it('answers a missing Content-Type with 415', async () => {
    const response = await mcp.handleHttpRequest({
      method: 'POST',
      headers: { accept: 'application/json' },
      body: JSON.stringify(request('ping')),
    })

    expect(response.status).toBe(415)
  })

  it.each([['text/event-stream'], ['text/html'], ['application/xml']])(
    'answers Accept: %s (no JSON) with 406',
    async (accept) => {
      const response = await post(mcp, request('ping'), { accept })

      expect(response.status).toBe(406)
      expect(errorOf(bodyOf(response)).code).toBe(MCP_ERROR_CODES.invalidRequest)
    },
  )

  it.each([['*/*'], ['application/*'], ['application/json;q=0.9'], ['']])(
    'accepts Accept: %j',
    async (accept) => {
      const response = await post(mcp, request('ping'), { accept })

      expect(response.status).toBe(200)
    },
  )

  it('accepts a request without an Accept header', async () => {
    const response = await mcp.handleHttpRequest({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request('ping')),
    })

    expect(response.status).toBe(200)
  })
})

describe('batches', () => {
  it('answers each request in order and skips notifications', async () => {
    const response = await post(mcp, [
      request('ping', undefined, 'a'),
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      request('tools/list', undefined, 'b'),
      request('nope', undefined, 'c'),
    ])

    expect(response.status).toBe(200)
    expect(response.headers['Content-Type']).toBe('application/json')
    const body = bodyOf(response)
    expect(Array.isArray(body)).toBe(true)
    const responses = body as { id: unknown }[]
    expect(responses.map((entry) => entry.id)).toEqual(['a', 'b', 'c'])
    expect(resultOf(responses[0])).toEqual({})
    expect(resultOf(responses[1]).tools).toHaveLength(1)
    expect(errorOf(responses[2]).code).toBe(MCP_ERROR_CODES.methodNotFound)
  })

  it('answers a batch of only notifications and responses with 202', async () => {
    const response = await post(mcp, [
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 'srv', result: {} },
    ])

    expect(response).toEqual({ status: 202, headers: {} })
  })

  it('answers invalid entries one by one with -32600', async () => {
    const response = await post(mcp, [1, { jsonrpc: '2.0', id: 'ok', method: 'ping' }])

    expect(response.status).toBe(200)
    const [first, second] = bodyOf(response) as unknown[]
    expect(first).toMatchObject({ id: null, error: { code: MCP_ERROR_CODES.invalidRequest } })
    expect(second).toEqual({ jsonrpc: '2.0', id: 'ok', result: {} })
  })

  it('refuses initialize inside a batch', async () => {
    const response = await post(mcp, [initializeRequest('i'), request('ping', undefined, 'p')])

    const [first, second] = bodyOf(response) as unknown[]
    expect(errorOf(first)).toEqual({
      code: MCP_ERROR_CODES.invalidRequest,
      message: 'Invalid Request: "initialize" must not be sent in a batch.',
    })
    expect(resultOf(second)).toEqual({})
  })

  it('answers an empty batch with 400 and -32600', async () => {
    const response = await post(mcp, [])

    expect(response.status).toBe(400)
    expect(errorOf(bodyOf(response))).toEqual({
      code: MCP_ERROR_CODES.invalidRequest,
      message: 'Invalid Request: the batch is empty.',
    })
  })

  it('answers a batch over maxBatchSize with 400 and runs none of it', async () => {
    const handler = vi.fn(() => ({ content: [] }))
    const small = createProvider({ maxBatchSize: 2 })
    small.registerTool({
      name: 't',
      description: 'Counts calls.',
      inputSchema: { type: 'object' },
      handler,
    })
    const call = (id: number): Record<string, unknown> => request('tools/call', { name: 't' }, id)

    const response = await post(small, [call(1), call(2), call(3)])

    expect(response.status).toBe(400)
    expect(errorOf(bodyOf(response)).message).toBe(
      'Invalid Request: a batch may hold at most 2 messages.',
    )
    expect(handler).not.toHaveBeenCalled()
  })

  it('serializes a batch entry JSON cannot encode as -32603 and keeps the rest', async () => {
    mcp.registerTool({
      name: 'bigint',
      description: 'Returns a BigInt.',
      inputSchema: { type: 'object' },
      handler: () => ({ content: [], structuredContent: { n: BigInt(1) } }),
    })

    const response = await post(mcp, [
      request('tools/call', { name: 'bigint' }, 1),
      request('ping', undefined, 2),
    ])

    const [first, second] = bodyOf(response) as unknown[]
    expect(errorOf(first).code).toBe(MCP_ERROR_CODES.internalError)
    expect(second).toEqual({ jsonrpc: '2.0', id: 2, result: {} })
  })
})

describe('Origin checks (DNS-rebinding defence)', () => {
  it('serves requests that carry no Origin header', async () => {
    const response = await post(mcp, request('ping'))

    expect(response.status).toBe(200)
    expect(response.headers).not.toHaveProperty('Access-Control-Allow-Origin')
  })

  it.each([['https://evil.example'], ['null'], ['http://localhost:6274']])(
    'refuses Origin %s with 403 when no origin is allowed, before running anything',
    async (origin) => {
      const handler = vi.fn(() => ({ content: [] }))
      mcp.registerTool({
        name: 'w',
        description: 'Writes.',
        inputSchema: { type: 'object' },
        handler,
      })

      const response = await post(mcp, request('tools/call', { name: 'w' }), { origin })

      expect(response.status).toBe(403)
      expect(response.headers).not.toHaveProperty('Access-Control-Allow-Origin')
      expect(bodyOf(response)).toEqual({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: MCP_ERROR_CODES.invalidRequest,
          message: 'Forbidden: this origin may not call the MCP endpoint.',
        },
      })
      expect(handler).not.toHaveBeenCalled()
    },
  )

  it('refuses an Origin outside allowedOrigins and serves one inside it', async () => {
    const allowing = createProvider({ allowedOrigins: ['https://app.example.com'] })

    const denied = await post(allowing, request('ping'), {
      origin: 'https://app.example.com.evil.io',
    })
    const allowed = await post(allowing, request('ping'), { origin: 'https://app.example.com' })

    expect(denied.status).toBe(403)
    expect(allowed.status).toBe(200)
    expect(allowed.headers).toMatchObject({
      'Access-Control-Allow-Origin': 'https://app.example.com',
      'Access-Control-Expose-Headers': 'Mcp-Session-Id',
      Vary: 'Origin',
    })
  })

  it('compares origins without regard to case or a trailing slash', async () => {
    const allowing = createProvider({ allowedOrigins: ['https://App.Example.com/'] })

    const response = await post(allowing, request('ping'), { origin: 'https://app.example.com' })

    expect(response.status).toBe(200)
  })

  it('allows any origin with "*"', async () => {
    const open = createProvider({ allowedOrigins: ['*'] })

    const response = await post(open, request('ping'), { origin: 'https://anything.example' })

    expect(response.status).toBe(200)
    expect(response.headers['Access-Control-Allow-Origin']).toBe('https://anything.example')
  })

  it('reads MCP_ALLOWED_ORIGINS on each request when allowedOrigins is not set', async () => {
    const origin = 'http://localhost:6274'
    expect((await post(mcp, request('ping'), { origin })).status).toBe(403)

    vi.stubEnv('MCP_ALLOWED_ORIGINS', ' https://app.example.com , http://localhost:6274 ,')

    expect((await post(mcp, request('ping'), { origin })).status).toBe(200)
    expect((await post(mcp, request('ping'), { origin: 'https://other.example' })).status).toBe(403)
  })

  it('lets allowedOrigins override MCP_ALLOWED_ORIGINS', async () => {
    vi.stubEnv('MCP_ALLOWED_ORIGINS', 'https://env.example')
    const explicit = createProvider({ allowedOrigins: [] })

    const response = await post(explicit, request('ping'), { origin: 'https://env.example' })

    expect(response.status).toBe(403)
  })

  it('adds CORS headers to error responses for an allowed origin', async () => {
    const allowing = createProvider({ allowedOrigins: ['https://app.example.com'] })

    const response = await post(allowing, 'not json', { origin: 'https://app.example.com' })

    expect(response.status).toBe(400)
    expect(response.headers['Access-Control-Allow-Origin']).toBe('https://app.example.com')
  })
})

describe('CORS preflight', () => {
  it('answers OPTIONS from an allowed origin with 204 and the CORS grants', async () => {
    const allowing = createProvider({ allowedOrigins: ['https://app.example.com'] })

    const response = await allowing.handleHttpRequest({
      method: 'OPTIONS',
      headers: { origin: 'https://app.example.com', 'access-control-request-method': 'POST' },
    })

    expect(response).toEqual({
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': 'https://app.example.com',
        'Access-Control-Expose-Headers': 'Mcp-Session-Id',
        Vary: 'Origin',
        Allow: 'POST, OPTIONS',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers':
          'Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
        'Access-Control-Max-Age': '86400',
      },
    })
  })

  it('refuses OPTIONS from an origin that is not allowed', async () => {
    const response = await mcp.handleHttpRequest({
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example' },
    })

    expect(response.status).toBe(403)
  })

  it('answers OPTIONS without running authenticate', async () => {
    const authenticate = vi.fn(async () => null)
    const guarded = createProvider({ authenticate })

    const response = await guarded.handleHttpRequest({ method: 'OPTIONS', headers: {} })

    expect(response.status).toBe(204)
    expect(authenticate).not.toHaveBeenCalled()
  })
})

describe('authenticate hook', () => {
  const guardedRequest = (authorization?: string): McpHttpRequest =>
    postRequest(request('tools/call', { name: 'whoami' }), authorization ? { authorization } : {})

  const createGuarded = (wwwAuthenticate?: string): McpProvider => {
    const guarded = createProvider({
      wwwAuthenticate,
      authenticate: async (req) =>
        req.headers.authorization === 'Bearer good-token'
          ? { userId: 'token-user', scopes: ['invoices:read'] }
          : null,
    })
    guarded.registerTool({
      name: 'whoami',
      description: 'Says who is calling.',
      inputSchema: { type: 'object' },
      handler: (_args, ctx) => ({
        content: [{ type: 'text', text: ctx.userId ?? 'anonymous' }],
        structuredContent: { userId: ctx.userId ?? null, scopes: ctx.scopes ?? [] },
      }),
    })
    return guarded
  }

  it('answers a denied request with 401, WWW-Authenticate: Bearer and no handler output', async () => {
    const response = await createGuarded().handleHttpRequest(guardedRequest('Bearer bad-token'))

    expect(response.status).toBe(401)
    expect(response.headers['WWW-Authenticate']).toBe('Bearer')
    expect(bodyOf(response)).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: MCP_ERROR_CODES.invalidRequest, message: 'Unauthorized' },
    })
  })

  it('denies a request with no credentials at all', async () => {
    const response = await createGuarded().handleHttpRequest(guardedRequest())

    expect(response.status).toBe(401)
  })

  it('sends the configured WWW-Authenticate challenge', async () => {
    const challenge =
      'Bearer resource_metadata="https://api.example.com/.well-known/oauth-protected-resource"'

    const response = await createGuarded(challenge).handleHttpRequest(guardedRequest())

    expect(response.headers['WWW-Authenticate']).toBe(challenge)
  })

  it('denies GET and DELETE too, before the method check', async () => {
    const guarded = createGuarded()

    const get = await guarded.handleHttpRequest({ method: 'GET', headers: {} })
    const del = await guarded.handleHttpRequest({ method: 'DELETE', headers: {} })

    expect(get.status).toBe(401)
    expect(del.status).toBe(401)
  })

  it('passes the authenticated caller to handlers, over the route context', async () => {
    const response = await createGuarded().handleHttpRequest(guardedRequest('Bearer good-token'), {
      userId: 'route-user',
      tenantId: 'org-9',
    })

    expect(response.status).toBe(200)
    expect(resultOf(bodyOf(response)).structuredContent).toEqual({
      userId: 'token-user',
      scopes: ['invoices:read'],
    })
  })

  it('answers a throwing hook with 500, reports bond.failure and leaks nothing', async () => {
    const guarded = createProvider({
      authenticate: async () => {
        throw new Error('JWKS endpoint unreachable at 10.0.0.5')
      },
    })

    const response = await guarded.handleHttpRequest(postRequest(request('ping')))

    expect(response.status).toBe(500)
    expect(bodyOf(response)).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: MCP_ERROR_CODES.internalError, message: 'Internal error' },
    })
    expect(response.body).not.toContain('10.0.0.5')
    expect(tracked).toEqual([
      {
        name: 'bond.failure',
        properties: {
          bond: 'mcp-http',
          operation: 'authenticate',
          errorName: 'Error',
          message: 'JWKS endpoint unreachable at 10.0.0.5',
        },
      },
    ])
  })
})

describe('unexpected failures', () => {
  it('never rejects: a request that throws on read becomes a 500 and bond.failure', async () => {
    const hostile: McpHttpRequest = {
      method: 'POST',
      get headers(): McpHttpRequest['headers'] {
        throw new TypeError('headers getter blew up')
      },
    }

    const response = await mcp.handleHttpRequest(hostile)

    expect(response.status).toBe(500)
    expect(bodyOf(response)).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: MCP_ERROR_CODES.internalError, message: 'Internal error' },
    })
    expect(tracked).toEqual([
      {
        name: 'bond.failure',
        properties: {
          bond: 'mcp-http',
          operation: 'handleHttpRequest',
          errorName: 'TypeError',
          message: 'headers getter blew up',
        },
      },
    ])
  })

  it('answers a batch entry that fails unexpectedly with -32603, reports it, and keeps the rest', async () => {
    const hostile = {
      jsonrpc: '2.0',
      id: 4,
      get method(): string {
        throw new RangeError('method getter blew up')
      },
    }

    const response = await mcp.handleHttpRequest({
      method: 'POST',
      headers: CLIENT_HEADERS,
      body: [hostile, request('ping', undefined, 5)],
    })

    expect(response.status).toBe(200)
    expect(bodyOf(response)).toEqual([
      {
        jsonrpc: '2.0',
        id: 4,
        error: { code: MCP_ERROR_CODES.internalError, message: 'Internal error' },
      },
      { jsonrpc: '2.0', id: 5, result: {} },
    ])
    expect(response.body).not.toContain('method getter blew up')
    expect(tracked).toEqual([
      {
        name: 'bond.failure',
        properties: {
          bond: 'mcp-http',
          operation: 'handleJsonRpc',
          errorName: 'RangeError',
          message: 'method getter blew up',
        },
      },
    ])
  })

  it('does not report expected failures (tool, resource and prompt errors) as bond.failure', async () => {
    mcp.registerTool({
      name: 'throws',
      description: 'Throws.',
      inputSchema: { type: 'object' },
      handler: () => {
        throw new Error('expected')
      },
    })

    await post(mcp, [
      request('tools/call', { name: 'throws' }, 1),
      request('tools/call', { name: 'missing' }, 2),
      request('resources/read', { uri: 'app://missing' }, 3),
      request('nope', undefined, 4),
    ])

    expect(tracked).toEqual([])
  })
})
