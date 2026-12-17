/**
 * Tests for the Ably RealtimeProvider: publishing (`broadcast` / `sendTo`),
 * rooms, signed token requests and join guards, token revocation, presence,
 * history and webhook intake. `fetch` is mocked; nothing reaches Ably.
 */
import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockTrackBondFailure, mockLogger } = vi.hoisted(() => ({
  mockTrackBondFailure: vi.fn(),
  mockLogger: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: (...args: unknown[]) => mockTrackBondFailure(...args),
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => mockLogger,
}))

import type { RealtimeProvider } from '@molecule/api-realtime'

import {
  ABLY_DEFAULT_CLIENT_CHANNEL_PREFIX,
  ABLY_DEFAULT_MAX_TOKEN_ROOMS,
  ABLY_DEFAULT_TOKEN_TTL_MS,
  createProvider,
  provider as defaultProvider,
} from '../provider.js'
import { AblyApiError } from '../transport.js'
import type { AblyTokenRequest } from '../types.js'

const KEY = 'appId.keyId:keySecret'
const BASIC = `Basic ${Buffer.from(KEY).toString('base64')}`
const BASE = 'https://rest.ably.io'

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

/** Answers every request with `201 {}`. */
function acceptAll(): void {
  fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({}, 201)))
}

/**
 * Reads the n-th request `fetch` was called with.
 * @param index - The call index (negative counts from the end).
 * @returns The URL, method, headers and parsed JSON body.
 */
function request(index = -1): { url: string; method?: string; headers: Headers; body: unknown } {
  const call = fetchMock.mock.calls.at(index)
  if (!call) throw new Error('fetch was not called')
  const [input, init = {}] = call
  return {
    url: String(input),
    method: init.method,
    headers: new Headers(init.headers),
    body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
  }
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

/**
 * Recomputes a token request's signature from Ably's spec, independently of
 * the code under test.
 * @param tokenRequest - The signed token request.
 * @param secret - The key secret.
 * @returns The expected base64 MAC.
 */
function expectedMac(tokenRequest: AblyTokenRequest, secret = 'keySecret'): string {
  const { keyName, ttl, capability, clientId, timestamp, nonce } = tokenRequest
  const text = `${keyName}\n${ttl}\n${capability}\n${clientId}\n${timestamp}\n${nonce}\n`
  return createHmac('sha256', secret).update(text).digest('base64')
}

/**
 * Signs a webhook body the way Ably does.
 * @param body - The raw body.
 * @param secret - The key secret.
 * @returns The `X-Ably-Signature` value.
 */
function sign(body: string, secret = 'keySecret'): string {
  return createHmac('sha256', secret).update(body).digest('base64')
}

/**
 * Reads the revocation targets of every `revokeTokens` request made so far.
 * @returns One target list per request.
 */
function revocationTargets(): unknown[] {
  return fetchMock.mock.calls.map((_call, index) => {
    const { body } = request(index)
    return body !== null && typeof body === 'object' && 'targets' in body ? body.targets : undefined
  })
}

beforeEach(() => {
  fetchMock.mockReset()
  mockTrackBondFailure.mockReset()
  for (const fn of Object.values(mockLogger)) fn.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  vi.stubEnv('ABLY_API_KEY', KEY)
  vi.stubEnv('ABLY_BASE_URL', undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('createProvider', () => {
  it('implements the RealtimeProvider interface', () => {
    const ably: RealtimeProvider = createProvider()
    for (const method of [
      'createRoom',
      'joinRoom',
      'leaveRoom',
      'broadcast',
      'sendTo',
      'onMessage',
      'onConnection',
      'onDisconnection',
      'onJoinRequest',
      'associateUser',
      'disconnect',
      'disconnectUser',
      'getPresence',
      'getRooms',
      'close',
    ] as const) {
      expect(typeof ably[method]).toBe('function')
    }
    expect(defaultProvider.clientChannel('a')).toBe('molecule:client:a')
  })

  it('reads no secret and makes no request when created', () => {
    vi.stubEnv('ABLY_API_KEY', undefined)
    expect(() => createProvider()).not.toThrow()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })

  it('rejects an unusable clientChannelPrefix, tokenTtlMs or maxTokenRooms', () => {
    expect(() => createProvider({ clientChannelPrefix: '' })).toThrow(TypeError)
    expect(() => createProvider({ clientChannelPrefix: 'client:*:' })).toThrow(/wildcard/)
    expect(() => createProvider({ clientChannelPrefix: '[meta]' })).toThrow(TypeError)
    expect(() => createProvider({ tokenTtlMs: 0 })).toThrow('tokenTtlMs')
    expect(() => createProvider({ tokenTtlMs: 1.5 })).toThrow('tokenTtlMs')
    expect(() => createProvider({ maxTokenRooms: -1 })).toThrow('maxTokenRooms')
    expect(() => createProvider({ maxTokenRooms: 2.5 })).toThrow('maxTokenRooms')
    expect(() => createProvider({ maxTokenRooms: 0 })).not.toThrow()
  })

  it('exports its defaults', () => {
    expect(ABLY_DEFAULT_CLIENT_CHANNEL_PREFIX).toBe('molecule:client:')
    expect(ABLY_DEFAULT_TOKEN_TTL_MS).toBe(3_600_000)
    expect(ABLY_DEFAULT_MAX_TOKEN_ROOMS).toBe(100)
  })
})

describe('broadcast', () => {
  it('publishes the event as an Ably message on the room channel with HTTP Basic auth', async () => {
    acceptAll()
    const ably = createProvider()

    await ably.broadcast('chat:42', 'message', { text: 'Hello!' })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const { url, method, headers, body } = request()
    expect(url).toBe(`${BASE}/channels/chat%3A42/messages`)
    expect(method).toBe('POST')
    expect(headers.get('authorization')).toBe(BASIC)
    expect(headers.get('x-ably-version')).toBe('1.2')
    expect(body).toEqual({ name: 'message', data: { text: 'Hello!' } })
  })

  it('does not throw for a room nobody joined (Ably delivers to whoever subscribed)', async () => {
    acceptAll()
    await expect(createProvider().broadcast('empty-room', 'e', 'x')).resolves.toBeUndefined()
  })

  it('encodes scalar payloads as JSON text and leaves out empty payloads', async () => {
    acceptAll()
    const ably = createProvider()

    await ably.broadcast('room', 'count', 42)
    expect(request().body).toEqual({ name: 'count', data: '42', encoding: 'json' })

    await ably.broadcast('room', 'ping', undefined)
    expect(request().body).toEqual({ name: 'ping' })
  })

  it('sends options.id as the Ably message ID', async () => {
    acceptAll()
    await createProvider().broadcast('room', 'e', 'x', { id: 'evt-1' })
    expect(request().body).toEqual({ name: 'e', data: 'x', id: 'evt-1' })
  })

  it('rejects an empty or multi-line room, an empty event and a bad ID without calling Ably', async () => {
    acceptAll()
    const ably = createProvider()

    await expect(ably.broadcast('', 'e', 1)).rejects.toThrow(TypeError)
    await expect(ably.broadcast('a\nb', 'e', 1)).rejects.toThrow(TypeError)
    await expect(ably.broadcast('room', '', 1)).rejects.toThrow('event name')
    await expect(ably.broadcast('room', 'e', 1, { id: '' })).rejects.toThrow('event ID')
    await expect(ably.broadcast('room', 'e', 1, { id: 'a\r\nb' })).rejects.toThrow('event ID')
    await expect(ably.broadcast('room', 'e', () => 1)).rejects.toThrow('JSON-serializable')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('throws the tagged config-missing error naming ABLY_API_KEY and tracks it when no key is set', async () => {
    vi.stubEnv('ABLY_API_KEY', undefined)

    const error = await rejection(createProvider().broadcast('room', 'e', 'x'))

    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect(error instanceof Error ? error.message : '').toContain('ABLY_API_KEY')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'realtime-ably',
      operation: 'broadcast',
      error: { name: 'AblyNotConfigured' },
    })
  })

  it('reads ABLY_API_KEY on each call, so a key resolved after creation is used', async () => {
    vi.stubEnv('ABLY_API_KEY', undefined)
    const ably = createProvider()
    acceptAll()

    vi.stubEnv('ABLY_API_KEY', 'late.key:lateSecret')
    await ably.broadcast('room', 'e', 'x')

    expect(request().headers.get('authorization')).toBe(
      `Basic ${Buffer.from('late.key:lateSecret').toString('base64')}`,
    )
  })

  it('prefers config.apiKey over ABLY_API_KEY', async () => {
    acceptAll()
    await createProvider({ apiKey: 'cfg.key:cfgSecret' }).broadcast('room', 'e', 'x')
    expect(request().headers.get('authorization')).toBe(
      `Basic ${Buffer.from('cfg.key:cfgSecret').toString('base64')}`,
    )
  })

  it('sends requests to ABLY_BASE_URL when it is set', async () => {
    acceptAll()
    const ably = createProvider()

    vi.stubEnv('ABLY_BASE_URL', 'http://localhost:9999/')
    await ably.broadcast('room', 'e', 'x')

    expect(request().url).toBe('http://localhost:9999/channels/room/messages')
  })

  it('throws AblyApiError for a vendor error and reports it with trackBondFailure', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { error: { code: 40101, statusCode: 401, message: 'Invalid credentials' } },
        401,
      ),
    )

    const error = await rejection(createProvider().broadcast('room', 'e', 'x'))

    expect(error).toBeInstanceOf(AblyApiError)
    expect(error).toMatchObject({ status: 401, code: 40101 })
    expect(error).not.toHaveProperty('statusCode')
    expect(mockTrackBondFailure).toHaveBeenCalledTimes(1)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'realtime-ably',
      operation: 'broadcast',
      error: { name: 'AblyHttp401' },
    })
  })
})

describe('sendTo / clientChannel', () => {
  it('publishes on the client channel molecule:client:<clientId>', async () => {
    acceptAll()
    await createProvider().sendTo('user-42', 'notice', { text: 'Only for you' })

    const { url, body } = request()
    expect(url).toBe(`${BASE}/channels/${encodeURIComponent('molecule:client:user-42')}/messages`)
    expect(body).toEqual({ name: 'notice', data: { text: 'Only for you' } })
  })

  it('uses a configured clientChannelPrefix', async () => {
    acceptAll()
    const ably = createProvider({ clientChannelPrefix: 'private:' })

    await ably.sendTo('u1', 'e', 'x')

    expect(ably.clientChannel('u1')).toBe('private:u1')
    expect(request().url).toBe(`${BASE}/channels/private%3Au1/messages`)
  })

  it('rejects a wildcard, empty or multi-line client ID', async () => {
    acceptAll()
    const ably = createProvider()

    expect(() => ably.clientChannel('*')).toThrow(/wildcard/)
    expect(() => ably.clientChannel('a:*')).toThrow(/wildcard/)
    expect(() => ably.clientChannel('')).toThrow(TypeError)
    await expect(ably.sendTo('a\nb', 'e', 'x')).rejects.toThrow('line break')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('tracks sendTo failures under the sendTo operation', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { code: 50000 } }, 500))

    await rejection(createProvider().sendTo('u1', 'e', 'x'))

    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'realtime-ably',
      operation: 'sendTo',
      error: { name: 'AblyHttp500' },
    })
  })
})

describe('rooms', () => {
  it('creates a room whose id is its name and returns copies', async () => {
    const ably = createProvider()

    const room = await ably.createRoom('chat:1', { metadata: { topic: 'a' } })
    room.clients.push('intruder')

    expect(room).toMatchObject({ id: 'chat:1', name: 'chat:1', metadata: { topic: 'a' } })
    expect((await ably.getRooms())[0]?.clients).toEqual([])
  })

  it('updates the options and metadata of an existing room', async () => {
    const ably = createProvider()
    await ably.createRoom('chat:1', { metadata: { topic: 'a' } })

    const updated = await ably.createRoom('chat:1', { metadata: { topic: 'b' }, persistent: true })

    expect(updated.metadata).toEqual({ topic: 'b' })
    await ably.joinRoom('chat:1', 'u1')
    await ably.leaveRoom('chat:1', 'u1')
    expect(await ably.getRooms()).toHaveLength(1)
  })

  it('rejects room names a token must never grant', async () => {
    const ably = createProvider()

    for (const name of ['', 'chat:*', '*', '[meta]log', ':leading', 'molecule:client:u1', 'a\nb']) {
      await expect(ably.createRoom(name)).rejects.toThrow(TypeError)
      await expect(ably.joinRoom(name, 'u1')).rejects.toThrow(TypeError)
    }
    await expect(ably.joinRoom('room', '*')).rejects.toThrow(/wildcard/)
  })

  it('joins a room without createRoom first and ignores a repeated join', async () => {
    const ably = createProvider()

    await ably.joinRoom('lobby', 'u1')
    await ably.joinRoom('lobby', 'u1')
    await ably.joinRoom('lobby', 'u2')

    expect(await ably.getRooms()).toEqual([{ id: 'lobby', name: 'lobby', clients: ['u1', 'u2'] }])
  })

  it('refuses a join past maxClients', async () => {
    const ably = createProvider()
    await ably.createRoom('small', { maxClients: 1 })
    await ably.joinRoom('small', 'u1')

    await expect(ably.joinRoom('small', 'u2')).rejects.toThrow('Room "small" is full (max 1)')
  })

  it('drops an empty non-persistent room on the last leave and ignores unknown leaves', async () => {
    const ably = createProvider()
    await ably.joinRoom('temp', 'u1')
    await ably.joinRoom('temp', 'u2')

    await ably.leaveRoom('temp', 'u3')
    await ably.leaveRoom('missing', 'u1')
    await ably.leaveRoom('temp', 'u1')
    expect((await ably.getRooms())[0]?.clients).toEqual(['u2'])

    await ably.leaveRoom('temp', 'u2')
    expect(await ably.getRooms()).toEqual([])
  })

  it('makes no Ably request for room bookkeeping', async () => {
    const ably = createProvider()
    await ably.createRoom('a')
    await ably.joinRoom('a', 'u1')
    await ably.leaveRoom('a', 'u1')
    await ably.getRooms()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('createTokenRequest', () => {
  it('signs a token request for the client channel without calling Ably', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    const ably = createProvider()

    const tokenRequest = await ably.createTokenRequest({ clientId: 'user-42' })

    expect(fetchMock).not.toHaveBeenCalled()
    expect(tokenRequest).toMatchObject({
      keyName: 'appId.keyId',
      clientId: 'user-42',
      ttl: 3_600_000,
      timestamp: 1_700_000_000_000,
      capability: '{"molecule:client:user-42":["subscribe"]}',
    })
    expect(tokenRequest.nonce).toMatch(/^[0-9a-f]{32}$/)
    expect(tokenRequest.mac).toBe(expectedMac(tokenRequest))
    expect(JSON.stringify(tokenRequest)).not.toContain('keySecret')
  })

  it('uses a fresh nonce for every request', async () => {
    const ably = createProvider()
    const first = await ably.createTokenRequest({ clientId: 'u1' })
    const second = await ably.createTokenRequest({ clientId: 'u1' })
    expect(first.nonce).not.toBe(second.nonce)
  })

  it('grants every requested room when no guard is registered', async () => {
    const tokenRequest = await createProvider().createTokenRequest({
      clientId: 'u1',
      rooms: ['lobby', 'chat:9', 'chat:10'],
    })

    expect(tokenRequest.capability).toBe(
      '{"chat:10":["presence","subscribe"],"chat:9":["presence","subscribe"],' +
        '"lobby":["presence","subscribe"],"molecule:client:u1":["subscribe"]}',
    )
    expect(tokenRequest.mac).toBe(expectedMac(tokenRequest))
  })

  it('grants the rooms the server joined the client to', async () => {
    const ably = createProvider()
    await ably.joinRoom('team:1', 'u1')
    await ably.joinRoom('team:2', 'u2')

    const tokenRequest = await ably.createTokenRequest({ clientId: 'u1' })

    expect(JSON.parse(tokenRequest.capability)).toEqual({
      'molecule:client:u1': ['subscribe'],
      'team:1': ['presence', 'subscribe'],
    })
  })

  it('passes each requested room to every guard and grants only rooms all guards allow', async () => {
    const ably = createProvider()
    const first = vi.fn(({ room }: { room: string }) => room !== 'secret')
    const second = vi.fn(async ({ room }: { room: string }) => room !== 'vip')
    ably.onJoinRequest(first)
    ably.onJoinRequest(second)

    const tokenRequest = await ably.createTokenRequest({
      clientId: 'u1',
      rooms: ['lobby', 'secret', 'vip'],
      auth: { userId: 'u1' },
      headers: { cookie: 'session=abc' },
    })

    expect(Object.keys(JSON.parse(tokenRequest.capability))).toEqual([
      'lobby',
      'molecule:client:u1',
    ])
    expect(first).toHaveBeenCalledWith({
      clientId: 'u1',
      room: 'lobby',
      auth: { userId: 'u1' },
      headers: { cookie: 'session=abc' },
    })
    // The second guard is never asked about a room the first one denied.
    expect(second.mock.calls.map(([call]) => call.room)).toEqual(['lobby', 'vip'])
  })

  it('passes auth {} and no headers to guards when the options carry none', async () => {
    const ably = createProvider()
    const guard = vi.fn(() => true)
    ably.onJoinRequest(guard)

    await ably.createTokenRequest({ clientId: 'u1', rooms: ['lobby'] })

    expect(guard).toHaveBeenCalledWith({ clientId: 'u1', room: 'lobby', auth: {} })
  })

  it('denies a room whose guard throws and logs the error', async () => {
    const ably = createProvider()
    const failure = new Error('db down')
    ably.onJoinRequest(({ room }) => {
      if (room === 'broken') throw failure
      return true
    })

    const tokenRequest = await ably.createTokenRequest({ clientId: 'u1', rooms: ['broken', 'ok'] })

    expect(Object.keys(JSON.parse(tokenRequest.capability))).toEqual(['molecule:client:u1', 'ok'])
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('denying join'), {
      error: failure,
    })
  })

  it('never grants wildcard, reserved, client-channel or non-string room names', async () => {
    const tokenRequest = await createProvider().createTokenRequest({
      clientId: 'u1',
      rooms: ['chat:*', '*', '[meta]x', ':x', 'molecule:client:u2', '', 'ok'],
    })

    expect(JSON.parse(tokenRequest.capability)).toEqual({
      'molecule:client:u1': ['subscribe'],
      ok: ['presence', 'subscribe'],
    })
    expect(mockLogger.warn).toHaveBeenCalledTimes(6)
  })

  it('considers only the first maxTokenRooms distinct rooms', async () => {
    const ably = createProvider({ maxTokenRooms: 2 })

    const tokenRequest = await ably.createTokenRequest({
      clientId: 'u1',
      rooms: ['a', 'a', 'b', 'c'],
    })

    expect(Object.keys(JSON.parse(tokenRequest.capability))).toEqual([
      'a',
      'b',
      'molecule:client:u1',
    ])
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('only the first 2'))
  })

  it('applies the configured capabilities and token lifetime', async () => {
    const ably = createProvider({
      roomCapability: ['subscribe', 'publish', 'presence'],
      clientChannelCapability: ['subscribe', 'history'],
      tokenTtlMs: 60_000,
    })

    const tokenRequest = await ably.createTokenRequest({ clientId: 'u1', rooms: ['r'] })
    const shortLived = await ably.createTokenRequest({ clientId: 'u1', ttlMs: 5_000 })

    expect(tokenRequest.ttl).toBe(60_000)
    expect(tokenRequest.capability).toBe(
      '{"molecule:client:u1":["history","subscribe"],"r":["presence","publish","subscribe"]}',
    )
    expect(shortLived.ttl).toBe(5_000)
    expect(shortLived.mac).toBe(expectedMac(shortLived))
  })

  it('refuses to sign a token that grants nothing (Ably would grant the whole key)', async () => {
    const ably = createProvider({ clientChannelCapability: [] })
    await expect(ably.createTokenRequest({ clientId: 'u1' })).rejects.toThrow('grants nothing')
  })

  it('rejects an unusable client ID or lifetime', async () => {
    const ably = createProvider()
    await expect(ably.createTokenRequest({ clientId: '*' })).rejects.toThrow(/wildcard/)
    await expect(ably.createTokenRequest({ clientId: '' })).rejects.toThrow(TypeError)
    await expect(ably.createTokenRequest({ clientId: 'u1', ttlMs: 0 })).rejects.toThrow('lifetime')
    await expect(ably.createTokenRequest({ clientId: 'u1', ttlMs: 1.5 })).rejects.toThrow(
      'lifetime',
    )
  })

  it('throws the config-missing error and tracks it when no key is set', async () => {
    vi.stubEnv('ABLY_API_KEY', undefined)

    const error = await rejection(createProvider().createTokenRequest({ clientId: 'u1' }))

    expect(error).toMatchObject({ errorKey: 'config.notConfigured' })
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'realtime-ably',
      operation: 'createTokenRequest',
      error: { name: 'AblyNotConfigured' },
    })
  })

  it('tracks a malformed key as a createTokenRequest failure', async () => {
    vi.stubEnv('ABLY_API_KEY', 'not-a-key')

    await expect(createProvider().createTokenRequest({ clientId: 'u1' })).rejects.toThrow(
      'not an Ably API key',
    )
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'realtime-ably',
      operation: 'createTokenRequest',
      error: { name: 'AblyError' },
    })
  })
})

describe('requestToken', () => {
  it('exchanges the signed token request with Ably without sending the API key', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        token: 'xVLyHw.token',
        keyName: 'appId.keyId',
        issued: 1_700_000_000_000,
        expires: 1_700_003_600_000,
        capability: '{"molecule:client:u1":["subscribe"]}',
        clientId: 'u1',
      }),
    )

    const details = await createProvider().requestToken({ clientId: 'u1' })

    const { url, method, headers, body } = request()
    expect(url).toBe(`${BASE}/keys/appId.keyId/requestToken`)
    expect(method).toBe('POST')
    expect(headers.has('authorization')).toBe(false)
    expect(body).toMatchObject({ keyName: 'appId.keyId', clientId: 'u1' })
    expect(JSON.stringify(body)).not.toContain('keySecret')
    expect(details).toEqual({
      token: 'xVLyHw.token',
      keyName: 'appId.keyId',
      issued: new Date(1_700_000_000_000),
      expires: new Date(1_700_003_600_000),
      capability: '{"molecule:client:u1":["subscribe"]}',
      clientId: 'u1',
    })
  })

  it('throws and tracks a response without a token', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ keyName: 'appId.keyId' }))

    await expect(createProvider().requestToken({ clientId: 'u1' })).rejects.toThrow(
      'without a token',
    )
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'realtime-ably',
      operation: 'requestToken',
      error: { name: 'AblyError' },
    })
  })

  it('throws AblyApiError when Ably refuses the token request', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: { code: 40104, message: 'Timestamp not current' } }, 401),
    )

    const error = await rejection(createProvider().requestToken({ clientId: 'u1' }))

    expect(error).toMatchObject({ name: 'AblyApiError', status: 401, code: 40104 })
  })
})

describe('disconnect / disconnectUser', () => {
  it('revokes the tokens of a client ID', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([{ target: 'clientId:u1', appliesAt: 1 }], 201))

    await createProvider().disconnect('u1')

    const { url, method, headers, body } = request()
    expect(url).toBe(`${BASE}/keys/appId.keyId/revokeTokens`)
    expect(method).toBe('POST')
    expect(headers.get('authorization')).toBe(BASIC)
    expect(body).toEqual({ targets: ['clientId:u1'] })
  })

  it('revokes the user ID plus every linked client ID, once each', async () => {
    acceptAll()
    const ably = createProvider()
    ably.associateUser('tab-1', 'user-1')
    ably.associateUser('tab-2', 'user-1')
    ably.associateUser('user-1', 'user-1')
    ably.associateUser('other', 'user-2')

    await ably.disconnectUser('user-1')

    expect(revocationTargets()).toEqual([['clientId:user-1', 'clientId:tab-1', 'clientId:tab-2']])
  })

  it('links the userId token option for disconnectUser', async () => {
    acceptAll()
    const ably = createProvider()
    await ably.createTokenRequest({ clientId: 'device-9', userId: 'user-1' })

    await ably.disconnectUser('user-1')

    expect(revocationTargets()).toEqual([['clientId:user-1', 'clientId:device-9']])
  })

  it('moves a client ID to its latest user', async () => {
    acceptAll()
    const ably = createProvider()
    ably.associateUser('tab-1', 'user-1')
    ably.associateUser('tab-1', 'user-2')

    await ably.disconnectUser('user-1')
    await ably.disconnectUser('user-2')

    expect(revocationTargets()).toEqual([
      ['clientId:user-1'],
      ['clientId:user-2', 'clientId:tab-1'],
    ])
  })

  it('splits more than 100 targets into several requests', async () => {
    acceptAll()
    const ably = createProvider()
    for (let index = 0; index < 150; index++) ably.associateUser(`tab-${index}`, 'user-1')

    await ably.disconnectUser('user-1')

    const batches = revocationTargets()
    expect(batches).toHaveLength(2)
    expect(Array.isArray(batches[0]) ? batches[0].length : 0).toBe(100)
    expect(Array.isArray(batches[1]) ? batches[1].length : 0).toBe(51)
  })

  it('throws and tracks a revocation Ably did not apply (array and results forms)', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse([{ target: 'clientId:u1', error: { code: 40000 } }], 201))
      .mockResolvedValueOnce(
        jsonResponse(
          { successCount: 0, failureCount: 1, results: [{ error: { code: 40000 } }] },
          201,
        ),
      )
    const ably = createProvider()

    await expect(ably.disconnect('u1')).rejects.toThrow('did not revoke the tokens of 1 client(s)')
    await expect(ably.disconnectUser('u1')).rejects.toThrow('did not revoke')

    expect(mockTrackBondFailure.mock.calls).toEqual([
      [{ bond: 'realtime-ably', operation: 'disconnect', error: { name: 'AblyError' } }],
      [{ bond: 'realtime-ably', operation: 'disconnectUser', error: { name: 'AblyError' } }],
    ])
  })

  it('throws AblyApiError when the key does not allow revocation', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: { code: 40160, message: 'Revocable tokens are not enabled' } }, 403),
    )

    const error = await rejection(createProvider().disconnect('u1'))

    expect(error).toBeInstanceOf(AblyApiError)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'realtime-ably',
      operation: 'disconnect',
      error: { name: 'AblyHttp403' },
    })
  })

  it('rejects a wildcard client or user ID without calling Ably', async () => {
    const ably = createProvider()
    await expect(ably.disconnect('*')).rejects.toThrow(/wildcard/)
    await expect(ably.disconnectUser('*')).rejects.toThrow(/wildcard/)
    expect(() => ably.associateUser('*', 'user-1')).toThrow(/wildcard/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('tracks a missing key under the disconnect operation', async () => {
    vi.stubEnv('ABLY_API_KEY', undefined)
    await expect(createProvider().disconnect('u1')).rejects.toMatchObject({
      errorKey: 'config.notConfigured',
    })
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'realtime-ably',
      operation: 'disconnect',
      error: { name: 'AblyNotConfigured' },
    })
  })
})

describe('getPresence', () => {
  it('reads the channel presence set, one entry per client ID', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse([
        {
          clientId: 'u1',
          connectionId: 'c1',
          action: 1,
          timestamp: 2_000,
          data: { status: 'busy' },
        },
        {
          clientId: 'u1',
          connectionId: 'c2',
          action: 1,
          timestamp: 1_000,
          data: { status: 'idle' },
        },
        { clientId: 'u2', action: 2, timestamp: 3_000, data: '"typing"', encoding: 'json' },
        { clientId: 'u3', action: 3, timestamp: 4_000 },
        { clientId: 'u4', action: 0, timestamp: 4_000 },
        { connectionId: 'anonymous', action: 1 },
        'not a record',
        { clientId: 'u5', action: 'update', timestamp: 5_000 },
      ]),
    )

    const presence = await createProvider().getPresence('chat:1')

    const { url, method, headers } = request()
    expect(url).toBe(`${BASE}/channels/chat%3A1/presence?limit=1000`)
    expect(method).toBe('GET')
    expect(headers.get('authorization')).toBe(BASIC)
    expect(presence).toEqual([
      { clientId: 'u1', joinedAt: new Date(1_000), metadata: { status: 'busy' } },
      { clientId: 'u2', joinedAt: new Date(3_000), metadata: { data: 'typing' } },
      { clientId: 'u5', joinedAt: new Date(5_000) },
    ])
  })

  it('reads at most 10 pages and logs when entries were left unread', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        jsonResponse([{ clientId: `u${fetchMock.mock.calls.length}`, action: 1 }], 200, {
          Link: '<./presence?limit=1000&page=n>; rel="next"',
        }),
      ),
    )

    const presence = await createProvider().getPresence('busy')

    expect(fetchMock).toHaveBeenCalledTimes(10)
    expect(presence).toHaveLength(10)
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('the rest were not read'))
  })

  it('rejects an empty room ID without calling Ably', async () => {
    await expect(createProvider().getPresence('')).rejects.toThrow('room ID')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('throws AblyApiError for a vendor error and tracks it', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { code: 50000 } }, 503))

    await expect(createProvider().getPresence('room')).rejects.toBeInstanceOf(AblyApiError)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'realtime-ably',
      operation: 'getPresence',
      error: { name: 'AblyHttp503' },
    })
  })
})

describe('getHistory', () => {
  it('reads stored messages with the given filters and decodes their payloads', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        [
          {
            id: 'm2',
            name: 'message',
            data: '{"text":"hi"}',
            encoding: 'json',
            clientId: 'u1',
            connectionId: 'c1',
            timestamp: 2_000,
          },
          { id: 'm1', name: 'count', data: '42', encoding: 'json', timestamp: 1_000 },
          { data: 'no name' },
          'ignored',
        ],
        200,
        { Link: '<./messages?page=2>; rel="next"' },
      ),
    )

    const history = await createProvider().getHistory('chat:1', {
      start: new Date(1_000),
      end: 5_000,
      limit: 50,
      direction: 'forwards',
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const { url, method } = request()
    expect(method).toBe('GET')
    expect(url).toBe(
      `${BASE}/channels/chat%3A1/messages?start=1000&end=5000&limit=50&direction=forwards`,
    )
    expect(history).toEqual([
      {
        id: 'm2',
        event: 'message',
        data: { text: 'hi' },
        clientId: 'u1',
        connectionId: 'c1',
        timestamp: new Date(2_000),
      },
      { id: 'm1', event: 'count', data: 42, timestamp: new Date(1_000) },
      { event: '', data: 'no name' },
    ])
  })

  it('sends no filters by default', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]))
    await expect(createProvider().getHistory('room')).resolves.toEqual([])
    expect(request().url).toBe(`${BASE}/channels/room/messages`)
  })

  it('rejects a bad limit, time or room ID without calling Ably', async () => {
    const ably = createProvider()
    await expect(ably.getHistory('room', { limit: 0 })).rejects.toThrow('from 1 to 1000')
    await expect(ably.getHistory('room', { limit: 1001 })).rejects.toThrow('from 1 to 1000')
    await expect(ably.getHistory('room', { limit: 2.5 })).rejects.toThrow('from 1 to 1000')
    await expect(ably.getHistory('room', { start: new Date('nope') })).rejects.toThrow(
      'history start',
    )
    await expect(ably.getHistory('room', { end: Number.NaN })).rejects.toThrow('history end')
    await expect(ably.getHistory('a\nb')).rejects.toThrow('room ID')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('handleWebhook', () => {
  /**
   * Builds a batched enveloped webhook body.
   * @param channelId - The channel.
   * @param data - The `messages` / `presence` arrays.
   * @returns The raw JSON text.
   */
  const batched = (channelId: string, data: Record<string, unknown>): string =>
    JSON.stringify({ items: [{ source: 'channel.message', data: { channelId, ...data } }] })

  it('verifies the signature and passes client messages to onMessage', async () => {
    const ably = createProvider()
    const onMessage = vi.fn()
    ably.onMessage(onMessage)
    const rawBody = batched('chat:1', {
      messages: [
        { name: 'message', clientId: 'u1', data: '{"text":"hi"}', encoding: 'json' },
        { name: 'message', data: 'server broadcast, no clientId' },
        { name: 'molecule:internal', clientId: 'u1', data: 'x' },
      ],
    })

    const result = await ably.handleWebhook({
      rawBody,
      headers: { 'X-Ably-Signature': sign(rawBody), 'content-type': 'application/json' },
    })

    expect(result).toEqual({ accepted: true, messages: 1, presence: 0, ignored: 2 })
    expect(onMessage).toHaveBeenCalledTimes(1)
    expect(onMessage).toHaveBeenCalledWith('chat:1', 'u1', 'message', { text: 'hi' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('turns presence enter into onConnection and leave into onDisconnection', async () => {
    acceptAll()
    const ably = createProvider()
    const onConnection = vi.fn(() => ({ userId: 'user-1' }))
    const onDisconnection = vi.fn()
    ably.onConnection(onConnection)
    ably.onDisconnection(onDisconnection)
    const rawBody = JSON.stringify({
      source: 'channel.presence',
      channel: 'lobby',
      presence: [
        { clientId: 'tab-1', connectionId: 'c1', action: 2, data: { mood: 'happy' } },
        { clientId: 'tab-1', action: 4, data: { mood: 'busy' } },
        { clientId: 'tab-2', action: 3 },
      ],
    })

    const result = await ably.handleWebhook({
      rawBody,
      headers: { 'x-ably-signature': sign(rawBody) },
    })

    expect(result).toEqual({ accepted: true, messages: 0, presence: 2, ignored: 1 })
    expect(onConnection).toHaveBeenCalledWith('tab-1', {
      room: 'lobby',
      connectionId: 'c1',
      data: { mood: 'happy' },
    })
    expect(onDisconnection).toHaveBeenCalledWith('tab-2', 'left lobby')

    // The userId the connection handler returned links the client for disconnectUser.
    await ably.disconnectUser('user-1')
    expect(revocationTargets()).toEqual([['clientId:user-1', 'clientId:tab-1']])
  })

  it('accepts the raw body as bytes and a header given as an array', async () => {
    const ably = createProvider()
    const onMessage = vi.fn()
    ably.onMessage(onMessage)
    const text = batched('room', { messages: [{ name: 'e', clientId: 'u1', data: 'x' }] })

    const result = await ably.handleWebhook({
      rawBody: new TextEncoder().encode(text),
      headers: { 'X-ABLY-SIGNATURE': [sign(text), 'ignored'] },
    })

    expect(result.accepted).toBe(true)
    expect(onMessage).toHaveBeenCalledWith('room', 'u1', 'e', 'x')
  })

  it('refuses a wrong signature and dispatches nothing', async () => {
    const ably = createProvider()
    const onMessage = vi.fn()
    ably.onMessage(onMessage)
    const rawBody = batched('room', { messages: [{ name: 'e', clientId: 'u1' }] })

    const result = await ably.handleWebhook({
      rawBody,
      headers: { 'x-ably-signature': sign(rawBody, 'otherSecret') },
    })

    expect(result).toEqual({
      accepted: false,
      reason: 'invalid-signature',
      messages: 0,
      presence: 0,
      ignored: 0,
    })
    expect(onMessage).not.toHaveBeenCalled()
  })

  it('refuses an unsigned request unless allowUnsigned is set', async () => {
    const ably = createProvider()
    const onMessage = vi.fn()
    ably.onMessage(onMessage)
    const rawBody = batched('room', { messages: [{ name: 'e', clientId: 'u1' }] })

    const refused = await ably.handleWebhook({ rawBody, headers: {} })
    const allowed = await ably.handleWebhook({ rawBody, headers: {}, allowUnsigned: true })

    expect(refused).toMatchObject({ accepted: false, reason: 'missing-signature' })
    expect(allowed).toMatchObject({ accepted: true, messages: 1 })
    expect(onMessage).toHaveBeenCalledTimes(1)
  })

  it('still checks a signature that is present when allowUnsigned is set', async () => {
    const rawBody = batched('room', {})
    const result = await createProvider().handleWebhook({
      rawBody,
      headers: { 'x-ably-signature': 'bogus' },
      allowUnsigned: true,
    })
    expect(result).toMatchObject({ accepted: false, reason: 'invalid-signature' })
  })

  it('refuses a body that is not an enveloped Ably webhook', async () => {
    const ably = createProvider()
    for (const rawBody of ['not json', '{"text":"bare data"}', '[]']) {
      const result = await ably.handleWebhook({
        rawBody,
        headers: { 'x-ably-signature': sign(rawBody) },
      })
      expect(result).toMatchObject({ accepted: false, reason: 'invalid-payload' })
    }
  })

  it('logs a throwing handler and keeps running the others', async () => {
    const ably = createProvider()
    const failure = new Error('handler broke')
    const after = vi.fn()
    ably.onMessage(() => {
      throw failure
    })
    ably.onMessage(after)
    const rawBody = batched('room', { messages: [{ name: 'e', clientId: 'u1' }] })

    const result = await ably.handleWebhook({
      rawBody,
      headers: { 'x-ably-signature': sign(rawBody) },
    })

    expect(result).toMatchObject({ accepted: true, messages: 1 })
    expect(after).toHaveBeenCalledTimes(1)
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('message handler threw'),
      {
        error: failure,
      },
    )
  })

  it('throws the config-missing error when no key is set to verify with', async () => {
    vi.stubEnv('ABLY_API_KEY', undefined)

    await expect(
      createProvider().handleWebhook({ rawBody: '{}', headers: {}, allowUnsigned: true }),
    ).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'realtime-ably',
      operation: 'handleWebhook',
      error: { name: 'AblyNotConfigured' },
    })
  })
})

describe('close', () => {
  it('forgets rooms, user links, handlers and guards', async () => {
    acceptAll()
    const ably = createProvider()
    const onMessage = vi.fn()
    ably.onMessage(onMessage)
    ably.onJoinRequest(() => false)
    ably.associateUser('tab-1', 'user-1')
    await ably.joinRoom('room', 'tab-1')

    await ably.close()

    expect(await ably.getRooms()).toEqual([])
    const rawBody = JSON.stringify({
      source: 'channel.message',
      channel: 'room',
      messages: [{ name: 'e', clientId: 'u1' }],
    })
    await ably.handleWebhook({ rawBody, headers: { 'x-ably-signature': sign(rawBody) } })
    expect(onMessage).not.toHaveBeenCalled()
    const tokenRequest = await ably.createTokenRequest({ clientId: 'u1', rooms: ['lobby'] })
    expect(Object.keys(JSON.parse(tokenRequest.capability))).toContain('lobby')
    await ably.disconnectUser('user-1')
    expect(revocationTargets()).toEqual([['clientId:user-1']])
  })
})
