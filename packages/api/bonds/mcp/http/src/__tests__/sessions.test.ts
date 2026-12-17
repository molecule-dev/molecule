/**
 * Stateful `Mcp-Session-Id` lifecycle: issue on initialize, require on every
 * later request, end with DELETE, expire after the idle TTL, evict the least
 * recently used, and bind each session to the caller that opened it.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { McpHttpResponse, McpProvider, McpRequestContext } from '@molecule/api-mcp'

import { MCP_ERROR_CODES, MCP_SESSION_HEADER } from '../protocol.js'
import { createProvider } from '../provider.js'
import { bodyOf, errorOf, initializeRequest, post, request, resultOf } from './helpers.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

let mcp: McpProvider

/** Opens a session and returns its id. */
const open = async (provider: McpProvider, ctx?: McpRequestContext): Promise<string> => {
  const response = await post(provider, initializeRequest(), {}, ctx)
  expect(response.status).toBe(200)
  const id = response.headers[MCP_SESSION_HEADER]
  expect(id).toMatch(UUID)
  return id
}

/** Ends a session with DELETE. */
const end = (
  provider: McpProvider,
  sessionId?: string,
  ctx?: McpRequestContext,
): Promise<McpHttpResponse> =>
  provider.handleHttpRequest(
    { method: 'DELETE', headers: sessionId ? { 'mcp-session-id': sessionId } : {} },
    ctx,
  )

/** Pings within a session. */
const ping = (
  provider: McpProvider,
  sessionId: string,
  ctx?: McpRequestContext,
): Promise<McpHttpResponse> =>
  post(provider, request('ping'), { [MCP_SESSION_HEADER]: sessionId }, ctx)

beforeEach(() => {
  mcp = createProvider({ sessions: true })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('session issue', () => {
  it('answers initialize with a fresh Mcp-Session-Id', async () => {
    const first = await open(mcp)
    const second = await open(mcp)

    expect(first).not.toBe(second)
  })

  it('issues no session when initialize fails', async () => {
    const response = await post(mcp, request('initialize', {}))

    expect(response.status).toBe(200)
    expect(errorOf(bodyOf(response)).code).toBe(MCP_ERROR_CODES.invalidParams)
    expect(response.headers).not.toHaveProperty(MCP_SESSION_HEADER)
  })

  it('lists DELETE in Allow when sessions are on', async () => {
    const response = await mcp.handleHttpRequest({ method: 'GET', headers: {} })

    expect(response.status).toBe(405)
    expect(response.headers.Allow).toBe('POST, DELETE, OPTIONS')
  })

  it('exposes the session header to an allowed browser origin', async () => {
    const browser = createProvider({ sessions: true, allowedOrigins: ['https://app.example.com'] })

    const response = await post(browser, initializeRequest(), { origin: 'https://app.example.com' })

    expect(response.headers[MCP_SESSION_HEADER]).toMatch(UUID)
    expect(response.headers['Access-Control-Expose-Headers']).toBe(MCP_SESSION_HEADER)
  })
})

describe('session use', () => {
  it('serves a request that carries a live session id', async () => {
    const sessionId = await open(mcp)

    const response = await ping(mcp, sessionId)

    expect(response.status).toBe(200)
    expect(resultOf(bodyOf(response))).toEqual({})
  })

  it('accepts the notifications/initialized notification within the session', async () => {
    const sessionId = await open(mcp)

    const response = await post(
      mcp,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { 'mcp-session-id': sessionId },
    )

    expect(response.status).toBe(202)
  })

  it('answers a request without the session header with 400', async () => {
    await open(mcp)

    const response = await post(mcp, request('tools/list'))

    expect(response.status).toBe(400)
    expect(errorOf(bodyOf(response))).toEqual({
      code: MCP_ERROR_CODES.invalidRequest,
      message:
        'Bad Request: the Mcp-Session-Id header is required. Send "initialize" to start a session.',
    })
  })

  it('answers an unknown session id with 404', async () => {
    const response = await ping(mcp, '00000000-0000-4000-8000-000000000000')

    expect(response.status).toBe(404)
    expect(errorOf(bodyOf(response)).message).toBe(
      'Session not found: it expired or was ended. Send "initialize" to start a new session.',
    )
  })

  it('requires the session header on a batch, even one holding initialize', async () => {
    const response = await post(mcp, [initializeRequest(), request('ping', undefined, 2)])

    expect(response.status).toBe(400)
  })

  it('sends nothing to a handler when the session is missing', async () => {
    const handler = vi.fn(() => ({ content: [] }))
    mcp.registerTool({
      name: 'w',
      description: 'Writes.',
      inputSchema: { type: 'object' },
      handler,
    })

    await post(mcp, request('tools/call', { name: 'w' }))

    expect(handler).not.toHaveBeenCalled()
  })
})

describe('DELETE termination', () => {
  it('ends the session with 204, after which it is unknown', async () => {
    const sessionId = await open(mcp)

    const ended = await end(mcp, sessionId)

    expect(ended).toEqual({ status: 204, headers: {} })
    expect((await ping(mcp, sessionId)).status).toBe(404)
    expect((await end(mcp, sessionId)).status).toBe(404)
  })

  it('leaves other sessions alive', async () => {
    const kept = await open(mcp)
    const ended = await open(mcp)

    await end(mcp, ended)

    expect((await ping(mcp, kept)).status).toBe(200)
  })

  it('answers DELETE without a session id with 400', async () => {
    const response = await end(mcp)

    expect(response.status).toBe(400)
    expect(errorOf(bodyOf(response)).code).toBe(MCP_ERROR_CODES.invalidRequest)
  })

  it('answers DELETE of an unknown session with 404', async () => {
    const response = await end(mcp, 'not-a-session')

    expect(response.status).toBe(404)
  })
})

describe('session ownership', () => {
  it('refuses a session id presented by a different user, and lets the owner keep it', async () => {
    const sessionId = await open(mcp, { userId: 'alice' })

    expect((await ping(mcp, sessionId, { userId: 'mallory' })).status).toBe(404)
    expect((await ping(mcp, sessionId)).status).toBe(404)
    expect((await end(mcp, sessionId, { userId: 'mallory' })).status).toBe(404)
    expect((await ping(mcp, sessionId, { userId: 'alice' })).status).toBe(200)
  })

  it('refuses a session id presented in a different tenant', async () => {
    const sessionId = await open(mcp, { userId: 'alice', tenantId: 'org-1' })

    const response = await ping(mcp, sessionId, { userId: 'alice', tenantId: 'org-2' })

    expect(response.status).toBe(404)
  })

  it('binds the session to the caller the authenticate hook returned', async () => {
    const guarded = createProvider({
      sessions: true,
      authenticate: async (req) => {
        const token = req.headers.authorization
        return typeof token === 'string' ? { userId: token.replace('Bearer ', '') } : null
      },
    })
    const response = await post(guarded, initializeRequest(), { authorization: 'Bearer alice' })
    const sessionId = response.headers[MCP_SESSION_HEADER]

    const asBob = await post(guarded, request('ping'), {
      authorization: 'Bearer bob',
      'mcp-session-id': sessionId,
    })
    const asAlice = await post(guarded, request('ping'), {
      authorization: 'Bearer alice',
      'mcp-session-id': sessionId,
    })

    expect(asBob.status).toBe(404)
    expect(asAlice.status).toBe(200)
  })
})

describe('session expiry and eviction', () => {
  it('expires a session idle for longer than sessionTtlMs', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const short = createProvider({ sessions: true, sessionTtlMs: 1_000 })
    const sessionId = await open(short)

    vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'))

    expect((await ping(short, sessionId)).status).toBe(404)
  })

  it('extends a session each time it is used', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const short = createProvider({ sessions: true, sessionTtlMs: 1_000 })
    const sessionId = await open(short)

    for (const at of ['00.900', '01.800', '02.700']) {
      vi.setSystemTime(new Date(`2026-01-01T00:00:${at}Z`))
      expect((await ping(short, sessionId)).status).toBe(200)
    }
    vi.setSystemTime(new Date('2026-01-01T00:00:03.700Z'))
    expect((await ping(short, sessionId)).status).toBe(404)
  })

  it('defaults to a 30 minute idle TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const sessionId = await open(mcp)

    vi.setSystemTime(new Date('2026-01-01T00:29:59Z'))
    expect((await ping(mcp, sessionId)).status).toBe(200)
    vi.setSystemTime(new Date('2026-01-01T00:59:59Z'))
    expect((await ping(mcp, sessionId)).status).toBe(404)
  })

  it('drops the least recently used session when maxSessions is reached', async () => {
    const small = createProvider({ sessions: true, maxSessions: 2 })
    const first = await open(small)
    const second = await open(small)
    expect((await ping(small, first)).status).toBe(200)

    const third = await open(small)

    expect((await ping(small, second)).status).toBe(404)
    expect((await ping(small, first)).status).toBe(200)
    expect((await ping(small, third)).status).toBe(200)
  })

  it('keeps live sessions when expired ones fill the store', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const small = createProvider({ sessions: true, maxSessions: 2, sessionTtlMs: 1_000 })
    const stale = await open(small)
    vi.setSystemTime(new Date('2026-01-01T00:00:00.500Z'))
    const live = await open(small)

    vi.setSystemTime(new Date('2026-01-01T00:00:01.200Z'))
    const fresh = await open(small)

    expect((await ping(small, stale)).status).toBe(404)
    expect((await ping(small, live)).status).toBe(200)
    expect((await ping(small, fresh)).status).toBe(200)
  })
})
