/**
 * Tests for the endpoints `attachHttpServer()` serves.
 *
 * A real `node:http` server on 127.0.0.1 (ephemeral port) stands in for the
 * API: each test sends real HTTP requests and asserts the status, headers and
 * JSON body a Pusher client (or Pusher's webhook sender) receives, and that
 * every other request still reaches the app's own handler exactly once.
 *
 * @module
 */

import { createHmac } from 'node:crypto'
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'node:http'
import { createServer, request } from 'node:http'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => mockLogger,
}))

import { createProvider } from '../provider.js'
import type { PusherAuthContext, PusherRealtimeConfig, PusherRealtimeProvider } from '../types.js'

const KEY = 'test-key'
const SECRET = 'test-secret'
const SOCKET = '1234.5678'

/** What a test request received. */
interface Reply {
  /** HTTP status. */
  status: number
  /** Response headers. */
  headers: IncomingHttpHeaders
  /** Response body text. */
  text: string
}

/**
 * The HMAC-SHA256 hex digest Pusher computes with the app secret.
 * @param payload - The signed text.
 * @returns The hex digest.
 */
const hmac = (payload: string): string => createHmac('sha256', SECRET).update(payload).digest('hex')

const appListener = vi.fn((_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(404, { 'Content-Type': 'text/plain' })
  res.end('app')
})

let server: Server
let port: number
let pusher: PusherRealtimeProvider

/**
 * Creates a provider with `config` and attaches it to the test server.
 * @param config - Provider configuration.
 * @returns The provider.
 */
const start = (config: PusherRealtimeConfig = {}): PusherRealtimeProvider => {
  pusher = createProvider(config)
  pusher.attachHttpServer(server)
  return pusher
}

/**
 * Sends one HTTP request to the test server.
 * @param options - Method, path, headers and body.
 * @param options.method - The HTTP method (default `POST`).
 * @param options.path - The request target.
 * @param options.headers - Request headers.
 * @param options.body - Request body.
 * @returns The response.
 */
const send = (options: {
  method?: string
  path: string
  headers?: Record<string, string>
  body?: string
}): Promise<Reply> =>
  new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'POST',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        )
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    req.end(options.body)
  })

/**
 * POSTs a form-encoded body, as pusher-js does.
 * @param path - The endpoint path.
 * @param fields - The form fields.
 * @param headers - Extra request headers.
 * @returns The response.
 */
const postForm = (
  path: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<Reply> =>
  send({
    path,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(fields).toString(),
  })

/**
 * Parses a JSON response body.
 * @param reply - The response.
 * @returns The parsed body.
 */
const json = (reply: Reply): unknown => JSON.parse(reply.text)

beforeEach(async () => {
  vi.clearAllMocks()
  vi.stubEnv('PUSHER_APP_ID', '123456')
  vi.stubEnv('PUSHER_KEY', KEY)
  vi.stubEnv('PUSHER_SECRET', SECRET)
  vi.stubEnv('NODE_ENV', 'test')
  vi.stubEnv('APP_ORIGIN', undefined)
  vi.stubEnv('SITE_ORIGIN', undefined)
  server = createServer(appListener)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (typeof address !== 'object' || address === null) throw new Error('server has no port')
  port = address.port
})

afterEach(async () => {
  await pusher.close()
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  vi.unstubAllEnvs()
})

describe('routing', () => {
  it("leaves every other request to the app's handler, exactly once", async () => {
    start()
    const reply = await send({ method: 'GET', path: '/api/users' })
    expect(reply).toMatchObject({ status: 404, text: 'app' })
    expect(appListener).toHaveBeenCalledTimes(1)
  })

  it("answers an endpoint request without the app's handler", async () => {
    start()
    const reply = await postForm('/pusher/auth', {
      socket_id: SOCKET,
      channel_name: 'private-room-lobby',
    })
    expect(reply.status).toBe(200)
    expect(appListener).not.toHaveBeenCalled()
  })

  it('does not crash on a request target the URL parser rejects', async () => {
    start()
    const reply = await send({ method: 'GET', path: '//[' })
    expect(reply).toMatchObject({ status: 404, text: 'app' })
    expect(appListener).toHaveBeenCalledTimes(1)
  })

  it('serves a custom base path, ignoring a trailing slash', async () => {
    start({ path: '/realtime/pusher/' })
    const served = await postForm('/realtime/pusher/auth', {
      socket_id: SOCKET,
      channel_name: 'private-room-lobby',
    })
    expect(served.status).toBe(200)
    const other = await postForm('/pusher/auth', {
      socket_id: SOCKET,
      channel_name: 'private-room-lobby',
    })
    expect(other).toMatchObject({ status: 404, text: 'app' })
  })

  it('installs one dispatcher even when attached twice', async () => {
    start()
    pusher.attachHttpServer(server)
    expect(server.listeners('request')).toHaveLength(1)
    await send({ method: 'GET', path: '/x' })
    expect(appListener).toHaveBeenCalledTimes(1)
  })

  it('gives the server its own handler back on close, and ignores attach after close', async () => {
    start()
    await pusher.close()
    expect(server.listeners('request')).toEqual([appListener])

    pusher.attachHttpServer(server)
    const reply = await postForm('/pusher/auth', {
      socket_id: SOCKET,
      channel_name: 'private-room-lobby',
    })
    expect(reply).toMatchObject({ status: 404, text: 'app' })
  })

  it('answers a preflight and refuses other methods', async () => {
    start()
    const preflight = await send({ method: 'OPTIONS', path: '/pusher/auth' })
    expect(preflight.status).toBe(204)
    expect(preflight.headers['access-control-allow-methods']).toBe('POST, OPTIONS')
    expect(preflight.headers['access-control-allow-headers']).toBe('Content-Type, Authorization')
    expect(preflight.headers['access-control-allow-origin']).toBe('*')

    const get = await send({ method: 'GET', path: '/pusher/user-auth' })
    expect(get.status).toBe(405)
    expect(get.headers.allow).toBe('POST')

    const webhookPreflight = await send({ method: 'OPTIONS', path: '/pusher/webhook' })
    expect(webhookPreflight.status).toBe(405)
    expect(webhookPreflight.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('survives a client that goes away mid-body, writing no reply', async () => {
    start()
    const received = new Promise<void>((resolve) => server.once('request', () => resolve()))
    const req = request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/pusher/auth',
      headers: { 'Content-Length': '1000' },
    })
    req.on('error', () => undefined)
    req.write('socket_id=1')
    await received
    req.destroy()

    await vi.waitFor(() =>
      expect(mockLogger.error).toHaveBeenCalledWith('Realtime Pusher endpoint failed', {
        error: expect.any(Error),
      }),
    )
    // The server still answers the next request.
    expect((await send({ method: 'GET', path: '/x' })).text).toBe('app')
  })

  it('answers 413 for a body over 1 MiB', async () => {
    start()
    const reply = await send({ path: '/pusher/auth', body: 'x'.repeat(1_048_577) })
    expect(reply.status).toBe(413)
    expect(json(reply)).toEqual({ error: 'Request body is too large' })
  })
})

describe('POST /pusher/auth', () => {
  it('signs a form-encoded subscription and answers JSON, uncached', async () => {
    start()
    const channelName = 'private-room-channel=3Ageneral'

    const reply = await postForm('/pusher/auth', { socket_id: SOCKET, channel_name: channelName })

    expect(reply.status).toBe(200)
    expect(reply.headers['content-type']).toBe('application/json')
    expect(reply.headers['cache-control']).toBe('no-store')
    expect(reply.headers['access-control-allow-origin']).toBe('*')
    expect(reply.headers['access-control-allow-credentials']).toBeUndefined()
    expect(json(reply)).toEqual({ auth: `${KEY}:${hmac(`${SOCKET}:${channelName}`)}` })
  })

  it('accepts a JSON body', async () => {
    start()
    const reply = await send({
      path: '/pusher/auth',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ socket_id: SOCKET, channel_name: 'private-room-lobby' }),
    })
    expect(reply.status).toBe(200)
  })

  it('reads a body with no Content-Type as form-encoded', async () => {
    start()
    const reply = await send({
      path: '/pusher/auth',
      body: `socket_id=${SOCKET}&channel_name=private-room-lobby`,
    })
    expect(reply.status).toBe(200)
  })

  it('answers 400 for a body it cannot use', async () => {
    start()
    const badJson = await send({
      path: '/pusher/auth',
      headers: { 'Content-Type': 'application/json' },
      body: '{nope',
    })
    expect(badJson.status).toBe(400)
    expect(json(badJson)).toEqual({ error: 'Invalid request body' })

    const array = await send({
      path: '/pusher/auth',
      headers: { 'Content-Type': 'application/json' },
      body: '[]',
    })
    expect(array.status).toBe(400)

    const noSocket = await postForm('/pusher/auth', { channel_name: 'private-room-lobby' })
    expect(json(noSocket)).toEqual({ error: 'Missing socket_id' })

    const noChannel = await postForm('/pusher/auth', { socket_id: SOCKET })
    expect(noChannel.status).toBe(400)
    expect(json(noChannel)).toEqual({ error: 'Missing channel_name' })
  })

  it('answers 403 with the denial when a guard refuses', async () => {
    start().onJoinRequest(() => false)
    const reply = await postForm('/pusher/auth', {
      socket_id: SOCKET,
      channel_name: 'private-room-lobby',
    })
    expect(reply.status).toBe(403)
    expect(json(reply)).toEqual({
      error: 'Pusher authorization denied: denied',
      errorKey: 'realtime.joinDenied',
    })
  })

  it('hands getUserId the query, extra fields and Authorization header, and links the user', async () => {
    const getUserId = vi.fn((_context: PusherAuthContext) => 'u1')
    const handler = vi.fn()
    start({ getUserId }).onConnection(handler)

    const reply = await postForm(
      '/pusher/auth?token=q',
      { socket_id: SOCKET, channel_name: `private-client-${SOCKET}`, room_hint: 'lobby' },
      { Cookie: 'sid=1', Authorization: 'Bearer abc' },
    )

    expect(reply.status).toBe(200)
    const auth = { token: 'q', room_hint: 'lobby', authorization: 'Bearer abc' }
    expect(getUserId).toHaveBeenCalledWith({
      socketId: SOCKET,
      auth,
      headers: expect.objectContaining({ cookie: 'sid=1' }),
    })
    expect(handler).toHaveBeenCalledWith(SOCKET, expect.objectContaining({ auth, userId: 'u1' }))
  })

  it('answers 503 naming the missing secret', async () => {
    start()
    vi.stubEnv('PUSHER_SECRET', undefined)
    const reply = await postForm('/pusher/auth', {
      socket_id: SOCKET,
      channel_name: 'private-room-lobby',
    })
    expect(reply.status).toBe(503)
    expect(json(reply)).toMatchObject({ errorKey: 'config.notConfigured' })
    expect(reply.text).toContain('PUSHER_SECRET is not set')
  })

  it('answers a bare 500 and logs when getUserId throws', async () => {
    start({
      getUserId: () => {
        throw new Error('session store down')
      },
    })
    const reply = await postForm('/pusher/auth', {
      socket_id: SOCKET,
      channel_name: 'private-room-lobby',
    })
    expect(reply.status).toBe(500)
    expect(json(reply)).toEqual({ error: 'Internal error' })
    expect(mockLogger.error).toHaveBeenCalledWith('Realtime Pusher endpoint failed', {
      error: expect.any(Error),
    })
  })
})

describe('POST /pusher/user-auth', () => {
  it('signs in the user getUserId resolves', async () => {
    start({ getUserId: async () => 'u1' })
    const reply = await postForm('/pusher/user-auth', { socket_id: SOCKET })
    const userData = '{"id":"u1"}'
    expect(reply.status).toBe(200)
    expect(json(reply)).toEqual({
      auth: `${KEY}:${hmac(`${SOCKET}::user::${userData}`)}`,
      user_data: userData,
    })
  })

  it('answers 403 and warns once when no getUserId is configured', async () => {
    start()
    const first = await postForm('/pusher/user-auth', { socket_id: SOCKET })
    await postForm('/pusher/user-auth', { socket_id: SOCKET })
    expect(first.status).toBe(403)
    expect(json(first)).toMatchObject({ errorKey: 'realtime.joinDenied' })
    expect(mockLogger.warn).toHaveBeenCalledTimes(1)
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('no getUserId is configured'),
    )
  })

  it('answers 403 without a warning for an anonymous request', async () => {
    start({ getUserId: () => undefined })
    const reply = await postForm('/pusher/user-auth', { socket_id: SOCKET })
    expect(reply.status).toBe(403)
    expect(mockLogger.warn).not.toHaveBeenCalled()
  })
})

describe('POST /pusher/webhook', () => {
  it('dispatches a signed webhook and answers 200 without CORS headers', async () => {
    const handler = vi.fn()
    start().onMessage(handler)
    const body = JSON.stringify({
      time_ms: Date.now(),
      events: [
        {
          name: 'client_event',
          channel: 'private-room-lobby',
          event: 'client-hi',
          data: '1',
          socket_id: SOCKET,
        },
      ],
    })

    const reply = await send({
      path: '/pusher/webhook',
      headers: {
        'Content-Type': 'application/json',
        'X-Pusher-Key': KEY,
        'X-Pusher-Signature': hmac(body),
      },
      body,
    })

    expect(reply.status).toBe(200)
    expect(json(reply)).toEqual({ ok: true })
    expect(reply.headers['access-control-allow-origin']).toBeUndefined()
    expect(handler).toHaveBeenCalledWith('lobby', SOCKET, 'hi', 1)
  })

  it('answers 401 for a webhook that is not signed with this app', async () => {
    start()
    const body = JSON.stringify({ time_ms: Date.now(), events: [] })
    const reply = await send({
      path: '/pusher/webhook',
      headers: { 'X-Pusher-Key': KEY, 'X-Pusher-Signature': hmac(`${body}x`) },
      body,
    })
    expect(reply.status).toBe(401)
    expect(json(reply)).toEqual({
      error: 'Pusher webhook signature does not match',
      errorKey: 'realtime.webhookRejected',
    })
  })
})

describe('CORS origin', () => {
  it('uses an explicit corsOrigin and allows credentials', async () => {
    start({ corsOrigin: 'https://app.example' })
    const reply = await postForm('/pusher/auth', {
      socket_id: SOCKET,
      channel_name: 'private-room-lobby',
    })
    expect(reply.headers['access-control-allow-origin']).toBe('https://app.example')
    expect(reply.headers['access-control-allow-credentials']).toBe('true')
  })

  it("uses the app's origin in production", async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SITE_ORIGIN', 'https://site.example')
    start()
    const reply = await send({ method: 'OPTIONS', path: '/pusher/auth' })
    expect(reply.headers['access-control-allow-origin']).toBe('https://site.example')

    vi.stubEnv('APP_ORIGIN', 'https://app.example')
    const preferred = await send({ method: 'OPTIONS', path: '/pusher/auth' })
    expect(preferred.headers['access-control-allow-origin']).toBe('https://app.example')
  })

  it('falls back to "*" in production with one warning when no origin is known', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    start()
    const first = await send({ method: 'OPTIONS', path: '/pusher/auth' })
    await send({ method: 'OPTIONS', path: '/pusher/auth' })
    expect(first.headers['access-control-allow-origin']).toBe('*')
    expect(mockLogger.warn).toHaveBeenCalledTimes(1)
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('corsOrigin defaulted to "*"'),
    )
  })
})
