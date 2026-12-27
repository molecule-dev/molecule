/**
 * Tests for the Pusher Channels RealtimeProvider.
 *
 * `fetch` is stubbed (no network): publishing is asserted on the exact Pusher
 * HTTP API calls, and authorization / webhooks on the exact signatures Pusher
 * checks. The bonded logger and failure telemetry are mocked so their calls
 * can be asserted.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockLogger, mockTrackBondFailure } = vi.hoisted(() => ({
  mockLogger: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  mockTrackBondFailure: vi.fn(),
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => mockLogger,
}))
vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: mockTrackBondFailure,
}))

import type { JoinRequest } from '@molecule/api-realtime'

import { PusherApiError, PusherAuthDeniedError, PusherWebhookError } from '../errors.js'
import { createProvider, provider as defaultProvider } from '../provider.js'
import type { PusherRealtimeProvider } from '../types.js'

const APP_ID = '123456'
const KEY = 'test-key'
const SECRET = 'test-secret'

const SOCKET = '1234.5678'
const OTHER_SOCKET = '8765.4321'

const mockFetch = vi.fn<typeof fetch>()

/**
 * The HMAC-SHA256 hex digest Pusher computes with the app secret.
 * @param payload - The signed text.
 * @returns The hex digest.
 */
const hmac = (payload: string): string => createHmac('sha256', SECRET).update(payload).digest('hex')

/**
 * Returns the parsed URL and body of each recorded Pusher API call.
 * @returns One entry per fetch call.
 */
const apiCalls = (): Array<{ method: string; url: URL; body: unknown }> =>
  mockFetch.mock.calls.map(([input, init]) => ({
    method: String(init?.method),
    url: new URL(String(input)),
    body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
  }))

/**
 * Builds the headers of a webhook signed with this app's credentials.
 * @param body - The raw webhook body.
 * @returns The webhook's headers.
 */
const signedHeaders = (body: string): Record<string, string> => ({
  'X-Pusher-Key': KEY,
  'X-Pusher-Signature': hmac(body),
})

/**
 * Builds a webhook body created now.
 * @param events - The webhook's events.
 * @param timeMs - The webhook's creation time.
 * @returns The JSON body.
 */
const webhookBody = (events: unknown[], timeMs = Date.now()): string =>
  JSON.stringify({ time_ms: timeMs, events })

/**
 * Runs a call that must fail and returns what it threw.
 * @param run - The failing call.
 * @returns The thrown value.
 */
const failure = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to throw')
}

let pusher: PusherRealtimeProvider

beforeEach(() => {
  vi.clearAllMocks()
  mockFetch.mockReset()
  mockFetch.mockImplementation(async () => new Response('{}', { status: 200 }))
  vi.stubGlobal('fetch', mockFetch)
  vi.stubEnv('PUSHER_APP_ID', APP_ID)
  vi.stubEnv('PUSHER_KEY', KEY)
  vi.stubEnv('PUSHER_SECRET', SECRET)
  vi.stubEnv('PUSHER_CLUSTER', undefined)
  vi.stubEnv('PUSHER_BASE_URL', undefined)
  pusher = createProvider()
})

afterEach(async () => {
  await pusher.close()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('createProvider', () => {
  it('reads no secret and calls nothing when created', () => {
    vi.stubEnv('PUSHER_APP_ID', undefined)
    vi.stubEnv('PUSHER_KEY', undefined)
    vi.stubEnv('PUSHER_SECRET', undefined)
    expect(() => createProvider()).not.toThrow()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('rejects an unknown channelType', () => {
    expect(() => createProvider({ channelType: 'public' as 'private' })).toThrow(
      `channelType must be 'private' or 'presence' (got "public")`,
    )
  })

  it('rejects an endpoint path that does not start with "/"', () => {
    expect(() => createProvider({ path: 'pusher' })).toThrow('must start with "/"')
  })

  it('exports a default provider', () => {
    expect(typeof defaultProvider.broadcast).toBe('function')
    expect(typeof defaultProvider.authenticateChannel).toBe('function')
  })
})

describe('publishing', () => {
  it('broadcasts to the room channel of a room joined by name', async () => {
    await pusher.broadcast('channel:general', 'message', { text: 'hi' })

    const [call] = apiCalls()
    expect(apiCalls()).toHaveLength(1)
    expect(call?.method).toBe('POST')
    expect(call?.url.pathname).toBe(`/apps/${APP_ID}/events`)
    expect(call?.body).toEqual({
      name: 'message',
      channels: ['private-room-channel=3Ageneral'],
      data: '{"text":"hi"}',
    })
  })

  it('broadcasts on presence channels when the provider uses them', async () => {
    const presence = createProvider({ channelType: 'presence' })
    await presence.broadcast('lobby', 'message', 1)
    expect(apiCalls()[0]?.body).toMatchObject({ channels: ['presence-room-lobby'], data: '1' })
    await presence.close()
  })

  it('sends a value with no JSON form as null', async () => {
    await pusher.sendTo(SOCKET, 'ping', undefined)
    expect(apiCalls()[0]?.body).toMatchObject({ data: 'null' })
  })

  it("sends to a client's own channel", async () => {
    await pusher.sendTo(SOCKET, 'notice', { a: 1 })
    expect(apiCalls()[0]?.body).toEqual({
      name: 'notice',
      channels: [`private-client-${SOCKET}`],
      data: '{"a":1}',
    })
  })

  it('refuses a client id that is not a socket id before calling Pusher', async () => {
    await expect(pusher.sendTo('user-1', 'notice', {})).rejects.toThrow(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("enforces Pusher's event-name rules before calling Pusher", async () => {
    await expect(pusher.broadcast('lobby', '', {})).rejects.toThrow('non-empty string')
    await expect(pusher.broadcast('lobby', 'e'.repeat(201), {})).rejects.toThrow(
      'Event name is 201 characters; Pusher allows 200',
    )
    await expect(pusher.broadcast('lobby', 'e'.repeat(200), {})).resolves.toBeUndefined()
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it("broadcasts to a managed room's members on their own channels", async () => {
    const room = await pusher.createRoom('team')
    await pusher.joinRoom(room.id, SOCKET)
    await pusher.joinRoom(room.id, OTHER_SOCKET)

    await pusher.broadcast(room.id, 'update', { v: 2 })

    expect(apiCalls()[0]?.body).toEqual({
      name: 'update',
      channels: [`private-client-${SOCKET}`, `private-client-${OTHER_SOCKET}`],
      data: '{"v":2}',
    })
  })

  it('splits a broadcast into requests of at most 100 channels', async () => {
    const room = await pusher.createRoom('big')
    for (let index = 0; index < 150; index += 1)
      await pusher.joinRoom(room.id, `${String(index)}.1`)

    await pusher.broadcast(room.id, 'update', {})

    const sizes = apiCalls().map((call) => {
      const body = call.body
      return typeof body === 'object' &&
        body !== null &&
        'channels' in body &&
        Array.isArray(body.channels)
        ? body.channels.length
        : 0
    })
    expect(sizes).toEqual([100, 50])
  })

  it('makes no request for an empty persistent managed room', async () => {
    const room = await pusher.createRoom('empty', { persistent: true })
    await pusher.broadcast(room.id, 'update', {})
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('reports a Pusher failure and rethrows it', async () => {
    mockFetch.mockImplementation(async () => new Response('Event too large', { status: 413 }))

    const error = await failure(() => pusher.broadcast('lobby', 'big', {}))

    expect(error).toBeInstanceOf(PusherApiError)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'realtime-pusher',
      operation: 'broadcast',
      error: { name: 'PusherHttp413' },
    })
  })

  it('throws a config-missing error when the credentials are missing', async () => {
    vi.stubEnv('PUSHER_SECRET', undefined)
    const error = await failure(() => pusher.sendTo(SOCKET, 'x', {}))
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('managed rooms', () => {
  it('creates rooms with increasing ids and returns a copy', async () => {
    const first = await pusher.createRoom('a', { metadata: { topic: 'x' } })
    const second = await pusher.createRoom('b')
    expect(first).toEqual({ id: 'room_1', name: 'a', clients: [], metadata: { topic: 'x' } })
    expect(second.id).toBe('room_2')

    first.clients.push('9.9')
    const [stored] = await pusher.getRooms()
    expect(stored).toMatchObject({ id: 'room_1', clients: [] })
  })

  it('joins idempotently and records presence', async () => {
    const room = await pusher.createRoom('a')
    await pusher.joinRoom(room.id, SOCKET)
    await pusher.joinRoom(room.id, SOCKET)

    const presence = await pusher.getPresence(room.id)
    expect(presence).toHaveLength(1)
    expect(presence[0]?.clientId).toBe(SOCKET)
    expect(presence[0]?.joinedAt).toBeInstanceOf(Date)
  })

  it('refuses an unknown room, a non-socket client and a full room', async () => {
    await expect(pusher.joinRoom('room_404', SOCKET)).rejects.toThrow(
      'Room "room_404" does not exist',
    )
    const room = await pusher.createRoom('a', { maxClients: 1 })
    await expect(pusher.joinRoom(room.id, 'user-1')).rejects.toThrow('not a Pusher socket id')
    await pusher.joinRoom(room.id, SOCKET)
    await expect(pusher.joinRoom(room.id, OTHER_SOCKET)).rejects.toThrow('is full (max 1)')
  })

  it('deletes a non-persistent room when its last member leaves', async () => {
    const room = await pusher.createRoom('a')
    await pusher.joinRoom(room.id, SOCKET)
    await pusher.leaveRoom(room.id, SOCKET)
    await expect(pusher.leaveRoom(room.id, SOCKET)).rejects.toThrow('does not exist')
  })

  it('keeps a persistent room and ignores a leave by a non-member', async () => {
    const room = await pusher.createRoom('a', { persistent: true })
    await pusher.joinRoom(room.id, SOCKET)
    await pusher.leaveRoom(room.id, OTHER_SOCKET)
    await pusher.leaveRoom(room.id, SOCKET)
    expect(await pusher.getPresence(room.id)).toEqual([])
  })
})

describe('getPresence', () => {
  it('explains that private rooms have no member list', async () => {
    await expect(pusher.getPresence('lobby')).rejects.toThrow("channelType: 'presence'")
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("lists a presence room's members from Pusher", async () => {
    mockFetch.mockImplementation(
      async () =>
        new Response(JSON.stringify({ users: [{ id: SOCKET }, { id: 42 }, { id: null }, 'bad'] })),
    )
    const presence = createProvider({ channelType: 'presence' })

    const members = await presence.getPresence('channel:general')

    expect(members.map((member) => member.clientId)).toEqual([SOCKET, '42'])
    expect(members[0]?.joinedAt).toBeInstanceOf(Date)
    const [call] = apiCalls()
    expect(call?.method).toBe('GET')
    expect(call?.url.pathname).toBe(
      `/apps/${APP_ID}/channels/presence-room-channel=3Ageneral/users`,
    )
    await presence.close()
  })

  it('returns no members for a malformed answer', async () => {
    mockFetch.mockImplementation(async () => new Response('{"users":"nope"}'))
    const presence = createProvider({ channelType: 'presence' })
    expect(await presence.getPresence('lobby')).toEqual([])
    await presence.close()
  })
})

describe('getRooms', () => {
  it('lists managed rooms and the occupied room channels of the provider type', async () => {
    mockFetch.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            channels: {
              'private-room-channel=3Ageneral': {},
              'private-room-=41': {},
              'presence-room-lobby': {},
              'private-client-1.1': {},
            },
          }),
        ),
    )
    const room = await pusher.createRoom('team')
    await pusher.joinRoom(room.id, SOCKET)

    const rooms = await pusher.getRooms()

    expect(rooms).toEqual([
      { id: 'room_1', name: 'team', clients: [SOCKET], metadata: undefined },
      { id: 'channel:general', name: 'channel:general', clients: [] },
    ])
    const [call] = apiCalls()
    expect(call?.url.pathname).toBe(`/apps/${APP_ID}/channels`)
    expect(call?.url.searchParams.get('filter_by_prefix')).toBe('private-room-')
  })

  it('returns copies of managed member lists', async () => {
    const room = await pusher.createRoom('team')
    await pusher.joinRoom(room.id, SOCKET)
    const [listed] = await pusher.getRooms()
    listed?.clients.push(OTHER_SOCKET)
    expect((await pusher.getPresence(room.id)).map((entry) => entry.clientId)).toEqual([SOCKET])
  })
})

describe('users', () => {
  it('terminates the user on Pusher and drops their clients from managed rooms', async () => {
    const room = await pusher.createRoom('team', { persistent: true })
    await pusher.joinRoom(room.id, SOCKET)
    await pusher.joinRoom(room.id, OTHER_SOCKET)
    pusher.associateUser(SOCKET, 'user/1')

    await pusher.disconnectUser('user/1', 'logout')

    expect((await pusher.getPresence(room.id)).map((entry) => entry.clientId)).toEqual([
      OTHER_SOCKET,
    ])
    const [call] = apiCalls()
    expect(call?.method).toBe('POST')
    expect(call?.url.pathname).toBe(`/apps/${APP_ID}/users/user%2F1/terminate_connections`)
    expect(call?.body).toEqual({})
  })

  it('updates local state even when Pusher refuses', async () => {
    mockFetch.mockImplementation(async () => new Response('nope', { status: 500 }))
    const room = await pusher.createRoom('team', { persistent: true })
    await pusher.joinRoom(room.id, SOCKET)
    pusher.associateUser(SOCKET, 'u1')

    await expect(pusher.disconnectUser('u1')).rejects.toBeInstanceOf(PusherApiError)
    expect(await pusher.getPresence(room.id)).toEqual([])
    expect(mockTrackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'disconnectUser', error: { name: 'PusherHttp500' } }),
    )
  })

  it('refuses an empty user id', async () => {
    await expect(pusher.disconnectUser('')).rejects.toThrow('non-empty string')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('ignores an association for a client that is not a socket id', async () => {
    const room = await pusher.createRoom('team', { persistent: true })
    await pusher.joinRoom(room.id, SOCKET)
    pusher.associateUser('not-a-socket', 'u1')
    pusher.associateUser(SOCKET, '')
    await pusher.disconnectUser('u1')
    expect(await pusher.getPresence(room.id)).toHaveLength(1)
  })

  it('moves a client to the user it was last associated with', async () => {
    const room = await pusher.createRoom('team', { persistent: true })
    await pusher.joinRoom(room.id, SOCKET)
    pusher.associateUser(SOCKET, 'u1')
    pusher.associateUser(SOCKET, 'u2')

    await pusher.disconnectUser('u1')
    expect(await pusher.getPresence(room.id)).toHaveLength(1)
    await pusher.disconnectUser('u2')
    expect(await pusher.getPresence(room.id)).toHaveLength(0)
  })

  it('drops the oldest association past 50 000 tracked clients', async () => {
    const room = await pusher.createRoom('team', { persistent: true })
    await pusher.joinRoom(room.id, '0.0')
    pusher.associateUser('0.0', 'first')
    for (let index = 1; index <= 50_000; index += 1)
      pusher.associateUser(`${String(index)}.0`, 'other')

    await pusher.disconnectUser('first')

    expect(await pusher.getPresence(room.id)).toHaveLength(1)
  })
})

describe('authenticateChannel', () => {
  it("signs a client's subscription to its own channel and runs the connection handlers", async () => {
    const handler = vi.fn(() => ({ userId: 'u1' }))
    pusher.onConnection(handler)
    const channelName = `private-client-${SOCKET}`

    const response = await pusher.authenticateChannel({
      socketId: SOCKET,
      channelName,
      auth: { token: 't' },
      headers: { cookie: 'sid=1' },
      userId: 'u0',
    })

    expect(response).toEqual({ auth: `${KEY}:${hmac(`${SOCKET}:${channelName}`)}` })
    expect(handler).toHaveBeenCalledWith(SOCKET, {
      auth: { token: 't' },
      headers: { cookie: 'sid=1' },
      userId: 'u0',
    })

    // The handler's userId wins over the request's.
    const room = await pusher.createRoom('team', { persistent: true })
    await pusher.joinRoom(room.id, SOCKET)
    await pusher.disconnectUser('u0')
    expect(await pusher.getPresence(room.id)).toHaveLength(1)
    await pusher.disconnectUser('u1')
    expect(await pusher.getPresence(room.id)).toHaveLength(0)
  })

  it('passes {} auth when none is given and logs a failing connection handler', async () => {
    const failing = vi.fn(() => {
      throw new Error('boom')
    })
    const next = vi.fn(async () => undefined)
    pusher.onConnection(failing)
    pusher.onConnection(next)

    await pusher.authenticateChannel({ socketId: SOCKET, channelName: `private-client-${SOCKET}` })

    expect(failing).toHaveBeenCalledWith(SOCKET, { auth: {} })
    expect(next).toHaveBeenCalledTimes(1)
    expect(mockLogger.error).toHaveBeenCalledWith('Realtime Pusher connection handler failed', {
      error: expect.any(Error),
    })
  })

  it("refuses another client's channel, without running handlers or linking the user", async () => {
    const handler = vi.fn()
    pusher.onConnection(handler)
    const room = await pusher.createRoom('team', { persistent: true })
    await pusher.joinRoom(room.id, SOCKET)

    const error = await failure(() =>
      pusher.authenticateChannel({
        socketId: SOCKET,
        channelName: `private-client-${OTHER_SOCKET}`,
        userId: 'attacker',
      }),
    )

    expect(error).toBeInstanceOf(PusherAuthDeniedError)
    expect(error).toMatchObject({ statusCode: 403, reason: 'channel belongs to another client' })
    expect(handler).not.toHaveBeenCalled()
    await pusher.disconnectUser('attacker')
    expect(await pusher.getPresence(room.id)).toHaveLength(1)
  })

  it('refuses a malformed socket id and a channel the bond does not own', async () => {
    await expect(
      pusher.authenticateChannel({ socketId: 'x', channelName: 'private-room-lobby' }),
    ).rejects.toMatchObject({ reason: 'invalid socket id' })
    for (const channelName of ['lobby', 'private-lobby', 'private-room-=41', 'presence-foo']) {
      await expect(
        pusher.authenticateChannel({ socketId: SOCKET, channelName }),
      ).rejects.toMatchObject({ statusCode: 403, reason: 'unknown channel' })
    }
  })

  it('throws a config-missing error when the secret is missing', async () => {
    vi.stubEnv('PUSHER_SECRET', undefined)
    await expect(
      pusher.authenticateChannel({ socketId: SOCKET, channelName: 'private-room-lobby' }),
    ).rejects.toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
  })

  it('signs a room subscription when no guard is registered', async () => {
    const channelName = 'private-room-channel=3Ageneral'
    const response = await pusher.authenticateChannel({ socketId: SOCKET, channelName })
    expect(response).toEqual({ auth: `${KEY}:${hmac(`${SOCKET}:${channelName}`)}` })
  })

  it('hands the guards the decoded room, the client, auth and headers', async () => {
    const guard = vi.fn((_request: JoinRequest) => true)
    pusher.onJoinRequest(guard)

    await pusher.authenticateChannel({
      socketId: SOCKET,
      channelName: 'private-room-channel=3Ageneral',
      auth: { token: 't' },
      headers: { cookie: 'sid=1' },
    })

    expect(guard).toHaveBeenCalledWith({
      clientId: SOCKET,
      room: 'channel:general',
      auth: { token: 't' },
      headers: { cookie: 'sid=1' },
    })
  })

  it('requires every guard to allow the join', async () => {
    const second = vi.fn(async () => false)
    const third = vi.fn(() => true)
    pusher.onJoinRequest(() => true)
    pusher.onJoinRequest(second)
    pusher.onJoinRequest(third)

    await expect(
      pusher.authenticateChannel({ socketId: SOCKET, channelName: 'private-room-lobby' }),
    ).rejects.toMatchObject({ statusCode: 403, errorKey: 'realtime.joinDenied', reason: 'denied' })
    expect(second).toHaveBeenCalledTimes(1)
    expect(third).not.toHaveBeenCalled()
  })

  it('denies and logs when a guard throws', async () => {
    pusher.onJoinRequest(() => {
      throw new Error('db down')
    })

    await expect(
      pusher.authenticateChannel({ socketId: SOCKET, channelName: 'private-room-lobby' }),
    ).rejects.toMatchObject({ reason: 'guard error' })
    expect(mockLogger.warn).toHaveBeenCalledWith(
      `Realtime join guard threw for room "lobby" (client "${SOCKET}") — denying join`,
      { error: expect.any(Error) },
    )
  })

  it('links the user only once the guards allow the join', async () => {
    const room = await pusher.createRoom('team', { persistent: true })
    await pusher.joinRoom(room.id, SOCKET)
    let allow = false
    pusher.onJoinRequest(() => allow)

    await expect(
      pusher.authenticateChannel({
        socketId: SOCKET,
        channelName: 'private-room-lobby',
        userId: 'u1',
      }),
    ).rejects.toBeInstanceOf(PusherAuthDeniedError)
    await pusher.disconnectUser('u1')
    expect(await pusher.getPresence(room.id)).toHaveLength(1)

    allow = true
    await pusher.authenticateChannel({
      socketId: SOCKET,
      channelName: 'private-room-lobby',
      userId: 'u1',
    })
    await pusher.disconnectUser('u1')
    expect(await pusher.getPresence(room.id)).toHaveLength(0)
  })

  it('refuses the other channel type and names the right channel', async () => {
    const guard = vi.fn(() => true)
    pusher.onJoinRequest(guard)

    await expect(
      pusher.authenticateChannel({ socketId: SOCKET, channelName: 'presence-room-lobby' }),
    ).rejects.toMatchObject({
      reason: 'rooms use private channels — subscribe to "private-room-lobby"',
    })
    expect(guard).not.toHaveBeenCalled()
  })

  it('signs a presence subscription with the client as the member', async () => {
    const presence = createProvider({ channelType: 'presence' })
    const channelName = 'presence-room-lobby'

    const response = await presence.authenticateChannel({ socketId: SOCKET, channelName })

    const channelData = JSON.stringify({ user_id: SOCKET })
    expect(response).toEqual({
      auth: `${KEY}:${hmac(`${SOCKET}:${channelName}:${channelData}`)}`,
      channel_data: channelData,
    })
    await presence.close()
  })
})

describe('authenticateUser', () => {
  it('signs the user data the response carries', async () => {
    const response = await pusher.authenticateUser({
      socketId: SOCKET,
      userId: 'u1',
      userInfo: { name: 'Ada' },
      watchlist: ['u2'],
    })

    const userData = '{"id":"u1","user_info":{"name":"Ada"},"watchlist":["u2"]}'
    expect(response).toEqual({
      auth: `${KEY}:${hmac(`${SOCKET}::user::${userData}`)}`,
      user_data: userData,
    })
  })

  it('links the connection to the user', async () => {
    const room = await pusher.createRoom('team', { persistent: true })
    await pusher.joinRoom(room.id, SOCKET)
    await pusher.authenticateUser({ socketId: SOCKET, userId: 'u1' })
    await pusher.disconnectUser('u1')
    expect(await pusher.getPresence(room.id)).toEqual([])
  })

  it('refuses a malformed socket id or a missing user', async () => {
    await expect(pusher.authenticateUser({ socketId: 'nope', userId: 'u1' })).rejects.toMatchObject(
      {
        statusCode: 403,
        reason: 'invalid socket id',
      },
    )
    await expect(pusher.authenticateUser({ socketId: SOCKET, userId: '' })).rejects.toMatchObject({
      reason: 'no signed-in user',
    })
  })
})

describe('webhooks', () => {
  it('verifies the key and the signature of the raw body', () => {
    const body = webhookBody([])
    expect(pusher.verifyWebhook(body, signedHeaders(body))).toBe(true)
    expect(pusher.verifyWebhook(new TextEncoder().encode(body), signedHeaders(body))).toBe(true)
    expect(
      pusher.verifyWebhook(body, { 'x-pusher-key': KEY, 'x-pusher-signature': [hmac(body)] }),
    ).toBe(true)
    expect(
      pusher.verifyWebhook(body, { ...signedHeaders(body), 'X-Pusher-Key': 'other-key' }),
    ).toBe(false)
    expect(pusher.verifyWebhook(body, { 'X-Pusher-Key': KEY })).toBe(false)
    expect(pusher.verifyWebhook(`${body} `, signedHeaders(body))).toBe(false)
  })

  it('needs the secret to verify', () => {
    vi.stubEnv('PUSHER_SECRET', undefined)
    const body = webhookBody([])
    expect(() => pusher.verifyWebhook(body, signedHeaders(body))).toThrow(
      'PUSHER_SECRET is not set',
    )
  })

  it('rejects an unsigned webhook with 401 before reading it', async () => {
    const handler = vi.fn()
    pusher.onMessage(handler)
    const body = webhookBody([
      { name: 'client_event', channel: 'private-room-lobby', event: 'client-x', socket_id: SOCKET },
    ])

    const error = await failure(() =>
      pusher.handleWebhook(body, { 'X-Pusher-Key': KEY, 'X-Pusher-Signature': 'f'.repeat(64) }),
    )

    expect(error).toBeInstanceOf(PusherWebhookError)
    expect(error).toMatchObject({ statusCode: 401, errorKey: 'realtime.webhookRejected' })
    expect(handler).not.toHaveBeenCalled()
  })

  it('rejects a signed body that is not a webhook with 400', async () => {
    await expect(pusher.handleWebhook('[]', signedHeaders('[]'))).rejects.toMatchObject({
      statusCode: 400,
    })
  })

  it('rejects a webhook older or newer than webhookMaxAgeMs', async () => {
    const fixedNow = 1_700_000_000_000
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow)
    try {
      const old = webhookBody([], fixedNow - 600_001)
      await expect(pusher.handleWebhook(old, signedHeaders(old))).rejects.toMatchObject({
        statusCode: 401,
        message: 'Pusher webhook is too old to accept',
      })
      const future = webhookBody([], fixedNow + 600_001)
      await expect(pusher.handleWebhook(future, signedHeaders(future))).rejects.toMatchObject({
        statusCode: 401,
      })
      const atEdge = webhookBody([], fixedNow + 600_000)
      await expect(pusher.handleWebhook(atEdge, signedHeaders(atEdge))).resolves.toEqual({
        timeMs: fixedNow + 600_000,
        events: [],
      })

      const strict = createProvider({ webhookMaxAgeMs: 1000 })
      const recent = webhookBody([], fixedNow - 5000)
      await expect(strict.handleWebhook(recent, signedHeaders(recent))).rejects.toMatchObject({
        statusCode: 401,
      })
      await strict.close()

      const unchecked = createProvider({ webhookMaxAgeMs: 0 })
      const ancient = webhookBody([], 0)
      await expect(unchecked.handleWebhook(ancient, signedHeaders(ancient))).resolves.toEqual({
        timeMs: 0,
        events: [],
      })
      await unchecked.close()
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('delivers a client event on a room channel to onMessage without its prefix', async () => {
    const handler = vi.fn()
    pusher.onMessage(handler)
    const body = webhookBody([
      {
        name: 'client_event',
        channel: 'private-room-channel=3Ageneral',
        event: 'client-typing',
        data: '{"on":true}',
        socket_id: SOCKET,
      },
    ])

    const webhook = await pusher.handleWebhook(Buffer.from(body), signedHeaders(body))

    expect(handler).toHaveBeenCalledWith('channel:general', SOCKET, 'typing', { on: true })
    expect(webhook.events[0]).toMatchObject({ name: 'client_event', room: 'channel:general' })
  })

  it('skips reserved, unprefixed, empty and non-room client events', async () => {
    const handler = vi.fn()
    pusher.onMessage(handler)
    const body = webhookBody([
      {
        name: 'client_event',
        channel: 'private-room-lobby',
        event: 'client-molecule:join',
        socket_id: SOCKET,
      },
      { name: 'client_event', channel: 'private-room-lobby', event: 'client-', socket_id: SOCKET },
      { name: 'client_event', channel: 'private-room-lobby', event: 'typing', socket_id: SOCKET },
      { name: 'client_event', channel: 'private-room-lobby', event: 'client-x' },
      {
        name: 'client_event',
        channel: `private-client-${SOCKET}`,
        event: 'client-x',
        socket_id: SOCKET,
      },
      { name: 'client_event', channel: 'foreign', event: 'client-x', socket_id: SOCKET },
    ])

    await pusher.handleWebhook(body, signedHeaders(body))

    expect(handler).not.toHaveBeenCalled()
  })

  it('keeps delivering when a message handler throws', async () => {
    const failing = vi.fn(() => {
      throw new Error('boom')
    })
    const next = vi.fn()
    pusher.onMessage(failing)
    pusher.onMessage(next)
    const body = webhookBody([
      {
        name: 'client_event',
        channel: 'private-room-lobby',
        event: 'client-x',
        data: 'hi',
        socket_id: SOCKET,
      },
    ])

    await pusher.handleWebhook(body, signedHeaders(body))

    expect(next).toHaveBeenCalledWith('lobby', SOCKET, 'x', 'hi')
    expect(mockLogger.error).toHaveBeenCalledWith('Realtime Pusher message handler failed', {
      error: expect.any(Error),
    })
  })

  it('treats a vacated client channel as a disconnection and forgets the client', async () => {
    const failing = vi.fn(() => {
      throw new Error('boom')
    })
    const handler = vi.fn()
    pusher.onDisconnection(failing)
    pusher.onDisconnection(handler)
    const team = await pusher.createRoom('team')
    const kept = await pusher.createRoom('kept', { persistent: true })
    await pusher.joinRoom(team.id, SOCKET)
    await pusher.joinRoom(kept.id, SOCKET)
    await pusher.joinRoom(kept.id, OTHER_SOCKET)
    const body = webhookBody([
      { name: 'channel_vacated', channel: `private-client-${SOCKET}` },
      { name: 'channel_vacated', channel: 'private-room-lobby' },
    ])

    await pusher.handleWebhook(body, signedHeaders(body))

    expect(handler).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledWith(SOCKET, 'connection closed')
    expect(mockLogger.error).toHaveBeenCalledWith('Realtime Pusher disconnection handler failed', {
      error: expect.any(Error),
    })
    expect((await pusher.getPresence(kept.id)).map((entry) => entry.clientId)).toEqual([
      OTHER_SOCKET,
    ])
    // The non-persistent room emptied and is gone.
    await expect(pusher.joinRoom(team.id, SOCKET)).rejects.toThrow('does not exist')
  })
})

describe('close', () => {
  it('is idempotent and drops every handler and room', async () => {
    const handler = vi.fn()
    pusher.onMessage(handler)
    const room = await pusher.createRoom('team', { persistent: true })

    await pusher.close()
    await pusher.close()

    const body = webhookBody([
      { name: 'client_event', channel: 'private-room-lobby', event: 'client-x', socket_id: SOCKET },
    ])
    await pusher.handleWebhook(body, signedHeaders(body))
    expect(handler).not.toHaveBeenCalled()
    await expect(pusher.joinRoom(room.id, SOCKET)).rejects.toThrow('does not exist')
  })
})
