import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ConnectionOptions, ConnectionState, PresenceInfo } from '@molecule/app-realtime'

import { SseRequestError } from '../errors.js'
import { createSseProvider, provider, SSE_DEFAULT_PATH } from '../provider.js'
import type {
  SseConfig,
  SseConnection,
  SseEventListener,
  SseEventSource,
  SseMessageEvent,
} from '../types.js'

// ---------------------------------------------------------------------------
// EventSource fake — a controllable stream
// ---------------------------------------------------------------------------

/**
 * Controllable stand-in for the browser's EventSource: records what the
 * provider opened and listens for, and lets tests fire server-sent events and
 * the connection `error` lifecycle event.
 */
class FakeEventSource implements SseEventSource {
  /** Every stream opened, in order. */
  static instances: FakeEventSource[] = []

  static latest(): FakeEventSource {
    const latest = FakeEventSource.instances.at(-1)
    if (!latest) throw new Error('No EventSource was opened')
    return latest
  }

  readonly url: string
  readonly init: { withCredentials?: boolean } | undefined
  closed = false
  private readonly listeners = new Map<string, Set<SseEventListener>>()

  constructor(url: string, init?: { withCredentials?: boolean }) {
    this.url = url
    this.init = init
    FakeEventSource.instances.push(this)
  }

  addEventListener(type: string, listener: SseEventListener): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: SseEventListener): void {
    const set = this.listeners.get(type)
    if (!set) return
    set.delete(listener)
    if (set.size === 0) this.listeners.delete(type)
  }

  close(): void {
    this.closed = true
  }

  /** Event names that currently have a listener, sorted. */
  listenedEvents(): string[] {
    return [...this.listeners.keys()].sort()
  }

  dispatch(type: string, event: SseMessageEvent): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event)
    }
  }

  /** A server-sent event as the browser delivers it: JSON text plus the stream's last id. */
  serverEvent(type: string, data: unknown, id = ''): void {
    this.dispatch(type, { data: JSON.stringify(data), lastEventId: id })
  }

  /** A server-sent event whose `data:` is the given text, verbatim. */
  rawEvent(type: string, raw: string): void {
    this.dispatch(type, { data: raw, lastEventId: '' })
  }

  /** The handshake event `@molecule/api-realtime-sse` writes first on every stream. */
  handshake(clientId: string): void {
    this.serverEvent('connected', { clientId })
  }

  /** The connection `error` lifecycle event: a plain Event, no payload. */
  fail(): void {
    this.dispatch('error', {})
  }
}

// ---------------------------------------------------------------------------
// fetch mock
// ---------------------------------------------------------------------------

const mockFetch = vi.fn<typeof fetch>()

/** A JSON response like the server's `respondJson`. */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/** One recorded POST. */
interface Posted {
  url: string
  init: RequestInit
  body: Record<string, unknown>
}

/** Every POST made so far, with its body parsed. */
const posted = (): Posted[] =>
  mockFetch.mock.calls.map(([url, init]) => ({
    url: String(url),
    init: init ?? {},
    body: JSON.parse(String(init?.body)) as Record<string, unknown>,
  }))

/** Lets queued promise callbacks (the delivery loop) run. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 50; turn += 1) {
    await Promise.resolve()
  }
}

/** A promise with its resolver, to hold a POST open. */
const deferred = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

/** Opens a connection against the fake EventSource (still 'connecting'). */
const open = async (
  config: SseConfig = {},
  options?: ConnectionOptions,
  url = '/',
): Promise<{ connection: SseConnection; source: FakeEventSource }> => {
  const connection = await createSseProvider({ eventSource: FakeEventSource, ...config }).connect(
    url,
    options,
  )
  return { connection, source: FakeEventSource.latest() }
}

/** Opens a connection and completes the handshake as `client-1`. */
const openConnected = async (
  config: SseConfig = {},
  options?: ConnectionOptions,
  url = '/',
): Promise<{ connection: SseConnection; source: FakeEventSource }> => {
  const result = await open(config, options, url)
  result.source.handshake('client-1')
  return result
}

beforeEach(() => {
  vi.resetAllMocks()
  FakeEventSource.instances = []
  mockFetch.mockImplementation(async () => jsonResponse(200, { ok: true }))
  vi.stubGlobal('fetch', mockFetch)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('@molecule/app-realtime-sse', () => {
  describe('provider conformance', () => {
    it('exports a typed default provider with connect()', () => {
      expect(provider).toBeDefined()
      expect(typeof provider.connect).toBe('function')
    })

    it('createSseProvider returns a provider with connect()', () => {
      expect(typeof createSseProvider().connect).toBe('function')
      expect(typeof createSseProvider({ path: '/events' }).connect).toBe('function')
    })

    it('exports the default endpoint path of @molecule/api-realtime-sse', () => {
      expect(SSE_DEFAULT_PATH).toBe('/sse')
    })

    it('the default provider opens the stream with the global EventSource', async () => {
      vi.stubGlobal('EventSource', FakeEventSource)
      const connection = await provider.connect('/')
      expect(FakeEventSource.latest().url).toBe('/sse')
      connection.disconnect()
    })

    it('connect() rejects, naming the fix, when the runtime has no EventSource', async () => {
      vi.stubGlobal('EventSource', undefined)
      await expect(provider.connect('/')).rejects.toThrow(
        'this runtime has no EventSource. Browsers have one; in React Native, Node or server-side rendering ' +
          'pass an implementation: createSseProvider({ eventSource }).',
      )
      expect(FakeEventSource.instances).toHaveLength(0)
    })

    it('a configured EventSource wins over the global one', async () => {
      class GlobalEventSource extends FakeEventSource {}
      vi.stubGlobal('EventSource', GlobalEventSource)
      const { source } = await open()
      expect(source).not.toBeInstanceOf(GlobalEventSource)
    })

    it('the connection has every RealtimeConnection method plus the SSE extras', async () => {
      const { connection } = await open()
      const methods = [
        'joinRoom',
        'leaveRoom',
        'send',
        'sendTo',
        'on',
        'off',
        'getPresence',
        'onPresenceChange',
        'disconnect',
        'isConnected',
        'getState',
        'onReconnect',
        'onStateChange',
        'getClientId',
        'getLastEventId',
        'onError',
      ] as const
      for (const method of methods) {
        expect(typeof connection[method]).toBe('function')
      }
    })
  })

  describe('opening the stream', () => {
    it('resolves immediately in the connecting state, before any handshake', async () => {
      const { connection } = await open()
      expect(connection.getState()).toBe('connecting')
      expect(connection.isConnected()).toBe(false)
      expect(connection.getClientId()).toBeUndefined()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      ['', '/sse'],
      ['/', '/sse'],
      ['https://api.example.com', 'https://api.example.com/sse'],
      ['https://api.example.com/', 'https://api.example.com/sse'],
      ['https://api.example.com/sse', 'https://api.example.com/sse'],
      ['/sse', '/sse'],
      ['/api', '/api/sse'],
      ['wss://api.example.com', 'https://api.example.com/sse'],
      ['ws://localhost:4000', 'http://localhost:4000/sse'],
    ])('connect(%j) opens %s', async (url, expected) => {
      const { source } = await open({}, undefined, url)
      expect(source.url).toBe(expected)
    })

    it('honors the path override for the stream and for POSTs', async () => {
      const { connection, source } = await open({ path: '/api/events' }, undefined, '/')
      expect(source.url).toBe('/api/events')
      source.handshake('client-1')
      connection.send('ping', 1)
      await settle()
      expect(posted()[0].url).toBe('/api/events')
    })

    it('sends auth as handshake query params', async () => {
      const { source } = await open(
        {},
        { auth: { token: 'abc 123', tenant: 'acme', attempt: 2, beta: true, skipped: undefined } },
        'https://api.example.com',
      )
      expect(source.url).toBe(
        'https://api.example.com/sse?token=abc+123&tenant=acme&attempt=2&beta=true',
      )
    })

    it('does not send cookies cross-origin unless withCredentials is set', async () => {
      const plain = await open()
      expect(plain.source.init).toEqual({ withCredentials: false })
      const credentialed = await open({ withCredentials: true })
      expect(credentialed.source.init).toEqual({ withCredentials: true })
    })

    it.each(['room', 'rooms', 'lastEventId'])(
      'rejects auth.%s, which the server reserves',
      async (key) => {
        await expect(
          createSseProvider({ eventSource: FakeEventSource }).connect('/', {
            auth: { [key]: 'x' },
          }),
        ).rejects.toThrow(`auth.${key} is not allowed`)
        expect(FakeEventSource.instances).toHaveLength(0)
      },
    )

    it('rejects when the EventSource constructor refuses the URL', async () => {
      class RefusingEventSource extends FakeEventSource {
        constructor(url: string, init?: { withCredentials?: boolean }) {
          super(url, init)
          throw new SyntaxError('Invalid URL')
        }
      }
      await expect(
        createSseProvider({ eventSource: RefusingEventSource }).connect('http://['),
      ).rejects.toThrow('Invalid URL')
    })

    it('listens for the protocol events on the stream', async () => {
      const { source } = await open()
      expect(source.listenedEvents()).toEqual([
        'connected',
        'error',
        'molecule:join-denied',
        'molecule:joined',
        'molecule:left',
        'molecule:presence',
      ])
    })
  })

  describe('handshake', () => {
    it('becomes connected when the server sends its client id', async () => {
      const { connection, source } = await open()
      const states: ConnectionState[] = []
      connection.onStateChange((state) => states.push(state))

      source.handshake('client-1')

      expect(connection.getState()).toBe('connected')
      expect(connection.isConnected()).toBe(true)
      expect(connection.getClientId()).toBe('client-1')
      expect(states).toEqual(['connected'])
    })

    it('does not fire reconnect handlers on the first connection', async () => {
      const { connection, source } = await open()
      const onReconnect = vi.fn()
      connection.onReconnect(onReconnect)
      source.handshake('client-1')
      expect(onReconnect).not.toHaveBeenCalled()
    })

    it('never hands the handshake to app handlers', async () => {
      const { connection, source } = await open()
      const handler = vi.fn()
      connection.on('connected', handler)
      source.handshake('client-1')
      expect(handler).not.toHaveBeenCalled()
    })

    it('treats a later event named "connected" as an app event', async () => {
      const { connection, source } = await openConnected()
      const handler = vi.fn()
      connection.on('connected', handler)

      source.serverEvent('connected', { clientId: 'someone-else', device: 'printer' })

      expect(handler).toHaveBeenCalledWith({ clientId: 'someone-else', device: 'printer' })
      expect(connection.getClientId()).toBe('client-1')
    })

    it('stays connecting when the first event carries no client id', async () => {
      const { connection, source } = await open()
      source.serverEvent('connected', { hello: 'world' })
      expect(connection.getState()).toBe('connecting')
      expect(connection.getClientId()).toBeUndefined()
    })
  })

  describe('rooms', () => {
    it('POSTs molecule:join with the client id and resolves on molecule:joined', async () => {
      const { connection, source } = await openConnected()
      let resolved = false
      const join = connection.joinRoom('channel:general').then(() => {
        resolved = true
      })
      await settle()

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const [request] = posted()
      expect(request.url).toBe('/sse')
      expect(request.init.method).toBe('POST')
      expect(request.init.headers).toEqual({ 'Content-Type': 'application/json' })
      expect(request.init.credentials).toBe('same-origin')
      expect(request.body).toEqual({
        clientId: 'client-1',
        event: 'molecule:join',
        data: { room: 'channel:general' },
      })
      // The POST is only an ack (202) — the verdict arrives on the stream.
      expect(resolved).toBe(false)

      source.serverEvent('molecule:joined', { room: 'channel:general' })
      await join
      expect(resolved).toBe(true)
      expect(connection._getJoinedRooms()).toEqual(new Set(['channel:general']))
    })

    it('repeats the handshake token as a Bearer header on every POST', async () => {
      const { connection } = await openConnected({}, { auth: { token: 'abc 123' } })
      void connection.joinRoom('a')
      connection.send('ping', 1)
      await settle()
      for (const request of posted()) {
        expect(request.init.headers).toEqual({
          'Content-Type': 'application/json',
          Authorization: 'Bearer abc 123',
        })
        // The token never travels in a POST URL.
        expect(request.url).toBe('/sse')
      }
      expect(posted()).toHaveLength(2)
    })

    it('takes the token from the connect URL too, and auth wins over the URL', async () => {
      const fromUrl = await openConnected({}, undefined, '/sse?token=url-token&tenant=acme')
      expect(fromUrl.source.url).toBe('/sse?token=url-token&tenant=acme')
      fromUrl.connection.send('ping', 1)
      await settle()
      expect(posted()[0].init.headers).toMatchObject({ Authorization: 'Bearer url-token' })

      mockFetch.mockClear()
      const overridden = await openConnected(
        {},
        { auth: { token: 'auth-token' } },
        '/sse?token=url-token&tenant=acme',
      )
      expect(overridden.source.url).toBe('/sse?tenant=acme&token=auth-token')
      overridden.connection.send('ping', 1)
      await settle()
      expect(posted()[0].init.headers).toMatchObject({ Authorization: 'Bearer auth-token' })
    })

    it('POSTs with credentials: include when withCredentials is set', async () => {
      const { connection } = await openConnected({ withCredentials: true })
      connection.send('ping', 1)
      await settle()
      expect(posted()[0].init.credentials).toBe('include')
    })

    it('defers a join made before the handshake, then sends it', async () => {
      const { connection, source } = await open()
      const join = connection.joinRoom('channel:general')
      await settle()
      expect(mockFetch).not.toHaveBeenCalled()

      source.handshake('client-1')
      await settle()
      expect(posted().map((request) => request.body)).toEqual([
        { clientId: 'client-1', event: 'molecule:join', data: { room: 'channel:general' } },
      ])

      source.serverEvent('molecule:joined', { room: 'channel:general' })
      await expect(join).resolves.toBeUndefined()
    })

    it('returns the same promise for a join already pending, and POSTs once', async () => {
      const { connection } = await openConnected()
      const first = connection.joinRoom('a')
      const second = connection.joinRoom('a')
      await settle()
      expect(second).toBe(first)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('resolves immediately for a room already confirmed, without a POST', async () => {
      const { connection, source } = await openConnected()
      const join = connection.joinRoom('a')
      source.serverEvent('molecule:joined', { room: 'a' })
      await join
      await settle()
      mockFetch.mockClear()

      await expect(connection.joinRoom('a')).resolves.toBeUndefined()
      await settle()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects with the server reason on molecule:join-denied and untracks the room', async () => {
      const { connection, source } = await openConnected()
      const join = connection.joinRoom('private:vip')
      source.serverEvent('molecule:join-denied', { room: 'private:vip', reason: 'members only' })
      await expect(join).rejects.toThrow('members only')
      expect(connection._getJoinedRooms().has('private:vip')).toBe(false)
    })

    it('rejects with a default message when the denial has no reason', async () => {
      const { connection, source } = await openConnected()
      const join = connection.joinRoom('private:vip')
      source.serverEvent('molecule:join-denied', { room: 'private:vip' })
      await expect(join).rejects.toThrow('Join denied for room "private:vip"')
    })

    it('a denied fire-and-forget join does not raise an unhandled rejection', async () => {
      const unhandled = vi.fn()
      process.on('unhandledRejection', unhandled)
      try {
        const { connection, source } = await openConnected()
        void connection.joinRoom('private:vip')
        source.serverEvent('molecule:join-denied', { room: 'private:vip', reason: 'no' })
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(unhandled).not.toHaveBeenCalled()
      } finally {
        process.off('unhandledRejection', unhandled)
      }
    })

    it('rejects the join and reports it when the join POST fails', async () => {
      const onError = vi.fn()
      mockFetch.mockImplementation(async () => jsonResponse(400, { error: 'Invalid join payload' }))
      const { connection } = await openConnected({ onError })

      const join = connection.joinRoom('')
      const error: unknown = await join.catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(SseRequestError)
      expect(error).toMatchObject({
        name: 'SseRequestError',
        operation: 'join',
        status: 400,
        code: 'Invalid join payload',
        body: { error: 'Invalid join payload' },
        message:
          '@molecule/app-realtime-sse: joinRoom("") failed: POST /sse responded 400 (Invalid join payload).',
      })
      expect(onError).toHaveBeenCalledTimes(1)
      expect(onError).toHaveBeenCalledWith(error)
      // The caller was told it failed, so it is not silently joined later.
      expect(connection._getJoinedRooms().has('')).toBe(false)
    })

    it('leaveRoom POSTs molecule:leave, untracks the room and clears its presence', async () => {
      const { connection, source } = await openConnected()
      const join = connection.joinRoom('a')
      source.serverEvent('molecule:joined', { room: 'a' })
      await join
      source.serverEvent('molecule:presence', { room: 'a', presence: [{ clientId: 'client-1' }] })
      expect(connection.getPresence('a')).toHaveLength(1)
      await settle()
      mockFetch.mockClear()

      await expect(connection.leaveRoom('a')).resolves.toBeUndefined()
      await settle()

      expect(posted().map((request) => request.body)).toEqual([
        { clientId: 'client-1', event: 'molecule:leave', data: { room: 'a' } },
      ])
      expect(connection._getJoinedRooms().has('a')).toBe(false)
      expect(connection.getPresence('a')).toEqual([])
    })

    it('leaveRoom cancels a join still pending for the room', async () => {
      const { connection } = await openConnected()
      const join = connection.joinRoom('a')
      await connection.leaveRoom('a')
      await expect(join).rejects.toThrow('Join for room "a" was cancelled by leaveRoom()')
    })

    it('leaveRoom while disconnected resolves without a POST', async () => {
      const { connection } = await open()
      void connection.joinRoom('a')
      await expect(connection.leaveRoom('a')).resolves.toBeUndefined()
      await settle()
      expect(mockFetch).not.toHaveBeenCalled()
      expect(connection._getJoinedRooms().size).toBe(0)
    })

    it('molecule:left from the server untracks the room', async () => {
      const { connection, source } = await openConnected()
      const join = connection.joinRoom('a')
      source.serverEvent('molecule:joined', { room: 'a' })
      await join
      source.serverEvent('molecule:left', { room: 'a' })
      expect(connection._getJoinedRooms().has('a')).toBe(false)
    })

    it('tracks a room the server confirmed without a joinRoom() call', async () => {
      const { connection, source } = await openConnected()
      source.serverEvent('molecule:joined', { room: 'user:42' })
      expect(connection._getJoinedRooms()).toEqual(new Set(['user:42']))
    })

    it('ignores malformed protocol payloads', async () => {
      const { connection, source } = await openConnected()
      const join = connection.joinRoom('a')
      source.serverEvent('molecule:joined', null)
      source.serverEvent('molecule:joined', { room: 7 })
      source.serverEvent('molecule:join-denied', 'nope')
      source.serverEvent('molecule:left', {})
      source.serverEvent('molecule:presence', { presence: [] })
      expect(connection._getJoinedRooms()).toEqual(new Set(['a']))

      source.serverEvent('molecule:joined', { room: 'a' })
      await expect(join).resolves.toBeUndefined()
    })
  })

  describe('sending', () => {
    it('send POSTs { clientId, event, data }', async () => {
      const { connection } = await openConnected()
      connection.send('typing', { on: true })
      await settle()
      expect(posted().map((request) => request.body)).toEqual([
        { clientId: 'client-1', event: 'typing', data: { on: true } },
      ])
    })

    it('sendTo wraps the event as molecule:room-send', async () => {
      const { connection } = await openConnected()
      connection.sendTo('channel:general', 'message:created', { body: 'hi' })
      await settle()
      expect(posted().map((request) => request.body)).toEqual([
        {
          clientId: 'client-1',
          event: 'molecule:room-send',
          data: { room: 'channel:general', event: 'message:created', data: { body: 'hi' } },
        },
      ])
    })

    it('delivers POSTs one at a time, in the order they were made', async () => {
      const first = deferred<Response>()
      mockFetch.mockImplementationOnce(() => first.promise)
      const { connection } = await openConnected()

      connection.send('one', 1)
      connection.sendTo('a', 'two', 2)
      connection.send('three', 3)
      await settle()
      // The second POST waits for the first to finish.
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(connection._getBufferedEvents()).toEqual([
        { event: 'two', data: 2, roomId: 'a' },
        { event: 'three', data: 3 },
      ])

      first.resolve(jsonResponse(200, { ok: true }))
      await settle()
      expect(posted().map((request) => request.body.event)).toEqual([
        'one',
        'molecule:room-send',
        'three',
      ])
      expect(connection._getBufferedEvents()).toEqual([])
    })

    it('buffers events sent before the handshake and delivers them in order, after the joins', async () => {
      const { connection, source } = await open()
      connection.send('one', 1)
      void connection.joinRoom('a')
      connection.sendTo('a', 'two', 2)
      expect(connection._getBufferedEvents()).toEqual([
        { event: 'one', data: 1 },
        { event: 'two', data: 2, roomId: 'a' },
      ])
      await settle()
      expect(mockFetch).not.toHaveBeenCalled()

      source.handshake('client-1')
      await settle()

      expect(posted().map((request) => request.body)).toEqual([
        { clientId: 'client-1', event: 'molecule:join', data: { room: 'a' } },
        { clientId: 'client-1', event: 'one', data: 1 },
        {
          clientId: 'client-1',
          event: 'molecule:room-send',
          data: { room: 'a', event: 'two', data: 2 },
        },
      ])
      expect(connection._getBufferedEvents()).toEqual([])
    })

    it('drops events beyond maxBufferSize while disconnected', async () => {
      const { connection } = await open({ maxBufferSize: 2 })
      connection.send('one', 1)
      connection.send('two', 2)
      connection.send('three', 3)
      expect(connection._getBufferedEvents()).toEqual([
        { event: 'one', data: 1 },
        { event: 'two', data: 2 },
      ])
    })

    it('buffers 100 events by default', async () => {
      const { connection } = await open()
      for (let index = 0; index < 105; index += 1) connection.send('n', index)
      expect(connection._getBufferedEvents()).toHaveLength(100)
    })

    it('drops events sent while disconnected when buffering is off', async () => {
      const { connection, source } = await open({ bufferEvents: false })
      connection.send('one', 1)
      expect(connection._getBufferedEvents()).toEqual([])
      source.handshake('client-1')
      await settle()
      expect(mockFetch).not.toHaveBeenCalled()

      // Connected sends still go out.
      connection.send('two', 2)
      await settle()
      expect(posted().map((request) => request.body.event)).toEqual(['two'])
    })

    it('_flushBuffer drains the buffered events without POSTing them', async () => {
      const { connection, source } = await open()
      connection.send('one', 1)
      expect(connection._flushBuffer()).toEqual([{ event: 'one', data: 1 }])
      expect(connection._getBufferedEvents()).toEqual([])
      source.handshake('client-1')
      await settle()
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('failed POSTs', () => {
    it('reports a 403 room send to onError with the status, code, body and a next step', async () => {
      const onError = vi.fn()
      mockFetch.mockImplementation(async () =>
        jsonResponse(403, { error: 'Not joined to room "a"' }),
      )
      const { connection } = await openConnected({ onError })

      connection.sendTo('a', 'chat', { text: 'yo' })
      await settle()

      expect(onError).toHaveBeenCalledTimes(1)
      const error: unknown = onError.mock.calls[0][0]
      expect(error).toBeInstanceOf(SseRequestError)
      expect(error).toMatchObject({
        operation: 'send',
        status: 403,
        code: 'Not joined to room "a"',
        body: { error: 'Not joined to room "a"' },
        message:
          '@molecule/app-realtime-sse: sendTo("a", "chat") failed: POST /sse responded 403 (Not joined to room "a"). ' +
          'sendTo() only reaches a room after joinRoom() for it has resolved.',
      })
    })

    it('explains a 404 (the server does not know the client id)', async () => {
      const onError = vi.fn()
      mockFetch.mockImplementation(async () => jsonResponse(404, { error: 'Unknown clientId' }))
      const { connection } = await openConnected({ onError })

      connection.send('ping', 1)
      await settle()

      expect(onError.mock.calls[0][0]).toMatchObject({
        operation: 'send',
        status: 404,
        code: 'Unknown clientId',
        message:
          '@molecule/app-realtime-sse: send("ping") failed: POST /sse responded 404 (Unknown clientId). ' +
          'The server has no stream with this client id for these credentials: the stream may have just dropped, ' +
          'the POST may have reached a different server instance than the stream, or it did not carry the cookie ' +
          'or token the stream was opened with.',
      })
    })

    it('reports a 5xx with a non-JSON body', async () => {
      const onError = vi.fn()
      mockFetch.mockImplementation(async () => new Response('Bad Gateway', { status: 502 }))
      const { connection } = await openConnected({ onError })

      connection.send('ping', 1)
      await settle()

      const error: unknown = onError.mock.calls[0][0]
      expect(error).toBeInstanceOf(SseRequestError)
      expect(error).toMatchObject({
        status: 502,
        code: undefined,
        body: 'Bad Gateway',
        message:
          '@molecule/app-realtime-sse: send("ping") failed: POST /sse responded 502 (Bad Gateway).',
      })
    })

    it('reports a network failure with its cause and no status', async () => {
      const onError = vi.fn()
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValue(cause)
      const { connection } = await openConnected({ onError })

      connection.send('ping', 1)
      await settle()

      const error: unknown = onError.mock.calls[0][0]
      expect(error).toBeInstanceOf(SseRequestError)
      expect(error).toMatchObject({
        operation: 'send',
        status: undefined,
        code: undefined,
        body: undefined,
        cause,
        message:
          '@molecule/app-realtime-sse: send("ping") failed: POST /sse did not complete (fetch failed).',
      })
    })

    it('reports a payload that cannot be serialized instead of throwing from send()', async () => {
      const onError = vi.fn()
      const { connection } = await openConnected({ onError })
      const circular: Record<string, unknown> = {}
      circular.self = circular

      expect(() => connection.send('ping', circular)).not.toThrow()
      await settle()

      expect(mockFetch).not.toHaveBeenCalled()
      expect(onError.mock.calls[0][0]).toBeInstanceOf(SseRequestError)
    })

    it('aborts a POST after requestTimeout and reports the timeout', async () => {
      vi.useFakeTimers()
      const onError = vi.fn()
      mockFetch.mockImplementation(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('This operation was aborted', 'AbortError'))
            })
          }),
      )
      const { connection } = await openConnected({ onError, requestTimeout: 2500 })

      connection.send('ping', 1)
      await vi.advanceTimersByTimeAsync(2499)
      expect(onError).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)

      expect(onError.mock.calls[0][0]).toMatchObject({
        status: undefined,
        message:
          '@molecule/app-realtime-sse: send("ping") failed: POST /sse timed out after 2500 ms.',
      })
    })

    it('keeps delivering after a failed POST', async () => {
      const onError = vi.fn()
      mockFetch.mockImplementationOnce(async () => jsonResponse(500, { error: 'Internal error' }))
      const { connection } = await openConnected({ onError })

      connection.send('one', 1)
      connection.send('two', 2)
      await settle()

      expect(posted().map((request) => request.body.event)).toEqual(['one', 'two'])
      expect(onError).toHaveBeenCalledTimes(1)
    })

    it('calls the config handler and every connection handler', async () => {
      const fromConfig = vi.fn()
      const first = vi.fn()
      const second = vi.fn()
      mockFetch.mockImplementation(async () => jsonResponse(500, { error: 'Internal error' }))
      const { connection } = await openConnected({ onError: fromConfig })
      connection.onError(first)
      connection.onError(second)

      connection.send('ping', 1)
      await settle()

      expect(fromConfig).toHaveBeenCalledTimes(1)
      expect(first).toHaveBeenCalledTimes(1)
      expect(second).toHaveBeenCalledTimes(1)
    })

    it('writes the failure with console.warn when no handler is registered', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      mockFetch.mockImplementation(async () => jsonResponse(500, { error: 'Internal error' }))
      const { connection } = await openConnected()

      connection.send('ping', 1)
      await settle()

      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(
        '[realtime] @molecule/app-realtime-sse: send("ping") failed: POST /sse responded 500 (Internal error).',
      )
    })

    it('never puts the handshake token in an error message', async () => {
      const onError = vi.fn()
      mockFetch.mockImplementation(async () => jsonResponse(404, { error: 'Unknown clientId' }))
      const { connection } = await openConnected(
        { onError },
        { auth: { token: 'super-secret' } },
        'https://api.example.com',
      )

      connection.send('ping', 1)
      await settle()

      const error = onError.mock.calls[0][0] as Error
      expect(error.message).toContain('POST https://api.example.com/sse responded 404')
      expect(error.message).not.toContain('super-secret')
    })
  })

  describe('receiving events', () => {
    it('adds a stream listener for each event name and dispatches its parsed payload', async () => {
      const { connection, source } = await openConnected()
      const handler = vi.fn()
      connection.on('message:created', handler)

      expect(source.listenedEvents()).toContain('message:created')
      source.serverEvent('message:created', { body: 'hi' })
      expect(handler).toHaveBeenCalledTimes(1)
      expect(handler).toHaveBeenCalledWith({ body: 'hi' })
    })

    it('calls every handler registered for an event', async () => {
      const { connection, source } = await openConnected()
      const first = vi.fn()
      const second = vi.fn()
      connection.on('tick', first)
      connection.on('tick', second)
      source.serverEvent('tick', 1)
      expect(first).toHaveBeenCalledWith(1)
      expect(second).toHaveBeenCalledWith(1)
    })

    it('off(event, handler) removes one handler and keeps the stream listener for the rest', async () => {
      const { connection, source } = await openConnected()
      const first = vi.fn()
      const second = vi.fn()
      connection.on('tick', first)
      connection.on('tick', second)

      connection.off('tick', first)
      source.serverEvent('tick', 1)
      expect(first).not.toHaveBeenCalled()
      expect(second).toHaveBeenCalledWith(1)
      expect(source.listenedEvents()).toContain('tick')

      connection.off('tick', second)
      expect(source.listenedEvents()).not.toContain('tick')
      expect(connection._getEventHandlers().has('tick')).toBe(false)
    })

    it('off(event) removes every handler and the stream listener', async () => {
      const { connection, source } = await openConnected()
      const handler = vi.fn()
      connection.on('tick', handler)
      connection.off('tick')
      source.serverEvent('tick', 1)
      expect(handler).not.toHaveBeenCalled()
      expect(source.listenedEvents()).not.toContain('tick')
    })

    it('off() for an unknown event or handler is a no-op', async () => {
      const { connection } = await openConnected()
      const handler = vi.fn()
      expect(() => connection.off('never')).not.toThrow()
      connection.on('tick', handler)
      expect(() => connection.off('tick', vi.fn())).not.toThrow()
      expect(connection._getEventHandlers().get('tick')?.size).toBe(1)
    })

    it('off() of a protocol event name keeps the protocol listener', async () => {
      const { connection, source } = await openConnected()
      connection.on('molecule:joined', vi.fn())
      connection.on('error', vi.fn())
      connection.off('molecule:joined')
      connection.off('error')
      expect(source.listenedEvents()).toContain('molecule:joined')
      expect(source.listenedEvents()).toContain('error')

      const join = connection.joinRoom('a')
      source.serverEvent('molecule:joined', { room: 'a' })
      await expect(join).resolves.toBeUndefined()
    })

    it('never dispatches reserved molecule:* events to app handlers', async () => {
      const { connection, source } = await openConnected()
      const leaked = vi.fn()
      for (const name of [
        'molecule:joined',
        'molecule:left',
        'molecule:join-denied',
        'molecule:presence',
        'molecule:future',
      ]) {
        connection.on(name, leaked)
      }
      source.serverEvent('molecule:joined', { room: 'a' })
      source.serverEvent('molecule:left', { room: 'a' })
      source.serverEvent('molecule:join-denied', { room: 'b', reason: 'no' })
      source.serverEvent('molecule:presence', { room: 'a', presence: [] })
      source.serverEvent('molecule:future', { anything: true })
      expect(leaked).not.toHaveBeenCalled()
    })

    it('delivers a non-JSON payload as the raw string, and "undefined" as undefined', async () => {
      const { connection, source } = await openConnected()
      const handler = vi.fn()
      connection.on('note', handler)
      source.rawEvent('note', 'plain text')
      source.rawEvent('note', 'undefined')
      expect(handler.mock.calls).toEqual([['plain text'], [undefined]])
    })

    it('dispatches a server event NAMED "error" to app handlers without dropping the stream', async () => {
      const { connection, source } = await openConnected()
      const handler = vi.fn()
      connection.on('error', handler)

      source.serverEvent('error', { code: 'quota' })

      expect(handler).toHaveBeenCalledWith({ code: 'quota' })
      expect(connection.getState()).toBe('connected')
      expect(source.closed).toBe(false)
    })

    it('ignores lifecycle events (no payload) on app event names', async () => {
      const { connection, source } = await openConnected()
      const handler = vi.fn()
      connection.on('open', handler)
      source.dispatch('open', {})
      expect(handler).not.toHaveBeenCalled()
    })

    it('listens for names registered before the stream is connected', async () => {
      const { connection, source } = await open()
      const handler = vi.fn()
      connection.on('tick', handler)
      source.handshake('client-1')
      source.serverEvent('tick', 1)
      expect(handler).toHaveBeenCalledWith(1)
    })

    it('_triggerEvent routes through the same pipeline', async () => {
      const { connection } = await openConnected()
      const handler = vi.fn()
      connection.on('tick', handler)
      connection.on('molecule:joined', handler)
      connection._triggerEvent('tick', 1)
      connection._triggerEvent('molecule:joined', { room: 'a' })
      expect(handler.mock.calls).toEqual([[1]])
      expect(connection._getJoinedRooms().has('a')).toBe(true)
    })
  })

  describe('presence', () => {
    it('stores molecule:presence per room and passes the room to handlers', async () => {
      const { connection, source } = await openConnected()
      const handler = vi.fn()
      connection.onPresenceChange(handler)
      const general: PresenceInfo[] = [{ clientId: 'client-1' }, { clientId: 'client-2' }]

      source.serverEvent('molecule:presence', { room: 'channel:general', presence: general })
      source.serverEvent('molecule:presence', {
        room: 'channel:random',
        presence: [{ clientId: 'client-1' }],
      })

      expect(connection.getPresence('channel:general')).toEqual(general)
      expect(connection.getPresence('channel:random')).toEqual([{ clientId: 'client-1' }])
      expect(connection.getPresence('channel:none')).toEqual([])
      expect(handler.mock.calls).toEqual([
        [general, 'channel:general'],
        [[{ clientId: 'client-1' }], 'channel:random'],
      ])
    })

    it('treats a missing presence list as empty', async () => {
      const { connection, source } = await openConnected()
      source.serverEvent('molecule:presence', { room: 'a', presence: [{ clientId: 'x' }] })
      source.serverEvent('molecule:presence', { room: 'a' })
      expect(connection.getPresence('a')).toEqual([])
    })

    it('returns copies, so callers cannot mutate the stored list', async () => {
      const { connection } = await openConnected()
      connection._setPresence('a', [{ clientId: 'x' }])
      connection.getPresence('a').push({ clientId: 'y' })
      expect(connection.getPresence('a')).toEqual([{ clientId: 'x' }])
    })
  })

  describe('reconnecting', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      // Jitter picks between 50% and 100% of the backoff; 0 pins it to 50%.
      vi.spyOn(Math, 'random').mockReturnValue(0)
    })

    it('closes a failed stream and reopens it after the backoff delay', async () => {
      const { connection, source } = await openConnected()
      const states: ConnectionState[] = []
      connection.onStateChange((state) => states.push(state))

      source.fail()

      expect(source.closed).toBe(true)
      expect(source.listenedEvents()).toEqual([])
      expect(connection.getState()).toBe('reconnecting')
      expect(connection.isConnected()).toBe(false)
      expect(connection.getClientId()).toBeUndefined()
      expect(FakeEventSource.instances).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(499)
      expect(FakeEventSource.instances).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(FakeEventSource.instances).toHaveLength(2)

      FakeEventSource.latest().handshake('client-2')
      expect(connection.getClientId()).toBe('client-2')
      expect(states).toEqual(['reconnecting', 'connected'])
    })

    it('doubles the delay after each failed attempt, up to maxReconnectDelay', async () => {
      const { source } = await openConnected(
        { maxReconnectDelay: 3000 },
        { reconnectDelay: 1000, maxRetries: 10 },
      )
      // Backoff 1000, 2000, 3000 (capped), 3000 — halved by the pinned jitter.
      const expectedDelays = [500, 1000, 1500, 1500]
      let current = source
      for (const delay of expectedDelays) {
        const opened = FakeEventSource.instances.length
        current.fail()
        await vi.advanceTimersByTimeAsync(delay - 1)
        expect(FakeEventSource.instances).toHaveLength(opened)
        await vi.advanceTimersByTimeAsync(1)
        expect(FakeEventSource.instances).toHaveLength(opened + 1)
        current = FakeEventSource.latest()
      }
    })

    it('jitters the delay up to the full backoff', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.999999)
      const { source } = await openConnected({}, { reconnectDelay: 1000 })
      source.fail()
      await vi.advanceTimersByTimeAsync(999)
      expect(FakeEventSource.instances).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(FakeEventSource.instances).toHaveLength(2)
    })

    it('re-joins every room with the NEW client id, then fires reconnect handlers', async () => {
      const { connection, source } = await openConnected()
      const first = connection.joinRoom('a')
      const second = connection.joinRoom('b')
      source.serverEvent('molecule:joined', { room: 'a' })
      source.serverEvent('molecule:joined', { room: 'b' })
      await Promise.all([first, second])
      await settle()
      mockFetch.mockClear()
      const onReconnect = vi.fn()
      connection.onReconnect(onReconnect)

      source.fail()
      await vi.advanceTimersByTimeAsync(500)
      expect(onReconnect).not.toHaveBeenCalled()
      FakeEventSource.latest().handshake('client-2')
      await settle()

      expect(onReconnect).toHaveBeenCalledTimes(1)
      expect(posted().map((request) => request.body)).toEqual([
        { clientId: 'client-2', event: 'molecule:join', data: { room: 'a' } },
        { clientId: 'client-2', event: 'molecule:join', data: { room: 'b' } },
      ])
    })

    it('keeps a join pending across a drop and resolves it on the new stream', async () => {
      const { connection, source } = await openConnected()
      const join = connection.joinRoom('a')
      await settle()

      source.fail()
      await vi.advanceTimersByTimeAsync(500)
      const next = FakeEventSource.latest()
      next.handshake('client-2')
      await settle()
      next.serverEvent('molecule:joined', { room: 'a' })

      await expect(join).resolves.toBeUndefined()
      expect(posted().map((request) => request.body.clientId)).toEqual(['client-1', 'client-2'])
    })

    it('does not reject a join whose POST failed because the stream dropped under it', async () => {
      const held = deferred<Response>()
      mockFetch.mockImplementationOnce(() => held.promise)
      const onError = vi.fn()
      const { connection, source } = await openConnected({ onError })
      const join = connection.joinRoom('a')
      await settle()

      source.fail()
      // The server forgot client-1 with its stream: the in-flight POST 404s.
      held.resolve(jsonResponse(404, { error: 'Unknown clientId' }))
      await settle()
      expect(onError).not.toHaveBeenCalled()
      expect(connection._getJoinedRooms().has('a')).toBe(true)

      await vi.advanceTimersByTimeAsync(500)
      const next = FakeEventSource.latest()
      next.handshake('client-2')
      await settle()
      next.serverEvent('molecule:joined', { room: 'a' })
      await expect(join).resolves.toBeUndefined()
    })

    it('reports an app event whose POST failed because the stream dropped under it', async () => {
      const held = deferred<Response>()
      mockFetch.mockImplementationOnce(() => held.promise)
      const onError = vi.fn()
      const { connection, source } = await openConnected({ onError })
      connection.send('ping', 1)
      await settle()

      source.fail()
      held.resolve(jsonResponse(404, { error: 'Unknown clientId' }))
      await settle()

      expect(onError).toHaveBeenCalledTimes(1)
      expect(onError.mock.calls[0][0]).toMatchObject({ operation: 'send', status: 404 })
    })

    it('reports a room the server refuses to re-join, and stops tracking it', async () => {
      const onError = vi.fn()
      const { connection, source } = await openConnected({ onError })
      const join = connection.joinRoom('private:vip')
      source.serverEvent('molecule:joined', { room: 'private:vip' })
      await join

      source.fail()
      await vi.advanceTimersByTimeAsync(500)
      const next = FakeEventSource.latest()
      next.handshake('client-2')
      next.serverEvent('molecule:join-denied', { room: 'private:vip', reason: 'denied' })

      expect(onError).toHaveBeenCalledTimes(1)
      expect((onError.mock.calls[0][0] as Error).message).toBe(
        '@molecule/app-realtime-sse: the server denied re-joining room "private:vip" (denied). ' +
          'Events for that room no longer arrive.',
      )
      expect(connection._getJoinedRooms().has('private:vip')).toBe(false)
    })

    it('buffers events sent while reconnecting and delivers them after the re-joins', async () => {
      const { connection, source } = await openConnected()
      const join = connection.joinRoom('a')
      source.serverEvent('molecule:joined', { room: 'a' })
      await join
      await settle()
      mockFetch.mockClear()

      source.fail()
      connection.sendTo('a', 'chat', { text: 'offline' })
      expect(connection._getBufferedEvents()).toEqual([
        { event: 'chat', data: { text: 'offline' }, roomId: 'a' },
      ])
      await vi.advanceTimersByTimeAsync(500)
      FakeEventSource.latest().handshake('client-2')
      await settle()

      expect(posted().map((request) => request.body)).toEqual([
        { clientId: 'client-2', event: 'molecule:join', data: { room: 'a' } },
        {
          clientId: 'client-2',
          event: 'molecule:room-send',
          data: { room: 'a', event: 'chat', data: { text: 'offline' } },
        },
      ])
    })

    it('keeps unsent events for the next stream, and drops them when buffering is off', async () => {
      const buffered = await openConnected()
      mockFetch.mockImplementationOnce(() => deferred<Response>().promise)
      buffered.connection.send('one', 1)
      buffered.connection.send('two', 2)
      await settle()
      buffered.source.fail()
      // 'one' was already in flight; 'two' had not been sent.
      expect(buffered.connection._getBufferedEvents()).toEqual([{ event: 'two', data: 2 }])

      const unbuffered = await openConnected({ bufferEvents: false })
      mockFetch.mockImplementationOnce(() => deferred<Response>().promise)
      unbuffered.connection.send('one', 1)
      unbuffered.connection.send('two', 2)
      await settle()
      unbuffered.source.fail()
      expect(unbuffered.connection._getBufferedEvents()).toEqual([])
    })

    it('re-attaches app event listeners to the new stream', async () => {
      const { connection, source } = await openConnected()
      const handler = vi.fn()
      connection.on('tick', handler)

      source.fail()
      await vi.advanceTimersByTimeAsync(500)
      const next = FakeEventSource.latest()
      expect(next.listenedEvents()).toContain('tick')
      next.handshake('client-2')
      next.serverEvent('tick', 2)
      expect(handler).toHaveBeenCalledWith(2)
    })

    it('ignores events a closed stream still dispatches', async () => {
      const { connection, source } = await openConnected()
      const handler = vi.fn()
      connection.on('tick', handler)
      const listeners: SseEventListener[] = []
      const original = source.removeEventListener.bind(source)
      // A polyfill that keeps dispatching after close(): keep the listeners.
      source.removeEventListener = (type, listener) => {
        listeners.push(listener)
        original(type, listener)
      }

      source.fail()
      for (const listener of listeners) listener({ data: '1', lastEventId: '' })

      expect(handler).not.toHaveBeenCalled()
      expect(connection.getState()).toBe('reconnecting')
    })

    it('sends the last event id back as ?lastEventId= on every reconnect', async () => {
      const { connection, source } = await openConnected({}, { auth: { token: 'abc' } })
      expect(connection.getLastEventId()).toBeUndefined()
      connection.on('tick', vi.fn())

      source.serverEvent('tick', 1, 'evt-7')
      // An event without its own id reports the stream's last id again.
      source.serverEvent('tick', 2, 'evt-7')
      expect(connection.getLastEventId()).toBe('evt-7')

      source.fail()
      await vi.advanceTimersByTimeAsync(500)
      expect(FakeEventSource.latest().url).toBe('/sse?token=abc&lastEventId=evt-7')

      // A new stream that has seen no id yet keeps the old resume position.
      FakeEventSource.latest().handshake('client-2')
      FakeEventSource.latest().fail()
      await vi.advanceTimersByTimeAsync(500)
      expect(FakeEventSource.latest().url).toBe('/sse?token=abc&lastEventId=evt-7')
    })

    it('seeds the resume position from a lastEventId in the connect URL', async () => {
      const { connection, source } = await open({}, undefined, '/sse?lastEventId=evt-3')
      expect(source.url).toBe('/sse?lastEventId=evt-3')
      expect(connection.getLastEventId()).toBe('evt-3')
    })

    it('stays connecting while the FIRST connection is being retried', async () => {
      const { connection, source } = await open()
      const states: ConnectionState[] = []
      connection.onStateChange((state) => states.push(state))

      source.fail()
      expect(connection.getState()).toBe('connecting')
      await vi.advanceTimersByTimeAsync(500)
      FakeEventSource.latest().handshake('client-1')

      expect(states).toEqual(['connected'])
    })

    it('gives up after maxRetries failed attempts in a row and rejects pending joins', async () => {
      const { connection, source } = await openConnected({}, { maxRetries: 2 })
      const join = connection.joinRoom('a')
      const states: ConnectionState[] = []
      connection.onStateChange((state) => states.push(state))

      source.fail()
      await vi.advanceTimersByTimeAsync(500)
      FakeEventSource.latest().fail()
      await vi.advanceTimersByTimeAsync(1000)
      expect(FakeEventSource.instances).toHaveLength(3)
      FakeEventSource.latest().fail()

      expect(connection.getState()).toBe('disconnected')
      expect(states).toEqual(['reconnecting', 'disconnected'])
      await expect(join).rejects.toThrow('Connection lost before join for room "a" was confirmed')
      await vi.advanceTimersByTimeAsync(60_000)
      expect(FakeEventSource.instances).toHaveLength(3)
    })

    it('counts retries per outage: a successful reconnect resets the count', async () => {
      const { connection, source } = await openConnected({}, { maxRetries: 1 })
      source.fail()
      await vi.advanceTimersByTimeAsync(500)
      FakeEventSource.latest().handshake('client-2')

      FakeEventSource.latest().fail()
      expect(connection.getState()).toBe('reconnecting')
      // First attempt of the new outage: the delay is back to the base.
      await vi.advanceTimersByTimeAsync(500)
      expect(FakeEventSource.instances).toHaveLength(3)
    })

    it('does not reconnect when autoReconnect is off', async () => {
      const { connection, source } = await openConnected({}, { autoReconnect: false })
      const join = connection.joinRoom('a')

      source.fail()

      expect(connection.getState()).toBe('disconnected')
      await expect(join).rejects.toThrow('Connection lost before join for room "a" was confirmed')
      await vi.advanceTimersByTimeAsync(60_000)
      expect(FakeEventSource.instances).toHaveLength(1)
    })

    it('refuses joins and drops sends once reconnection has given up', async () => {
      const { connection, source } = await openConnected({}, { autoReconnect: false })
      source.fail()

      await expect(connection.joinRoom('a')).rejects.toThrow(
        '@molecule/app-realtime-sse: cannot join room "a": the connection is closed. Open a new one with connect().',
      )
      connection.send('ping', 1)
      expect(connection._getBufferedEvents()).toEqual([])
    })

    it('a state handler may disconnect() during a drop without a reconnect being scheduled', async () => {
      const { connection, source } = await openConnected()
      connection.onStateChange((state) => {
        if (state === 'reconnecting') connection.disconnect()
      })

      source.fail()
      await vi.advanceTimersByTimeAsync(60_000)

      expect(connection.getState()).toBe('disconnected')
      expect(FakeEventSource.instances).toHaveLength(1)
    })

    it('_triggerReconnect simulates the notification only', async () => {
      const { connection } = await open()
      const onReconnect = vi.fn()
      connection.onReconnect(onReconnect)
      connection._triggerReconnect()
      expect(connection.getState()).toBe('connected')
      expect(onReconnect).toHaveBeenCalledTimes(1)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('disconnect', () => {
    it('closes the stream, detaches its listeners and reports disconnected', async () => {
      const { connection, source } = await openConnected()
      const states: ConnectionState[] = []
      connection.onStateChange((state) => states.push(state))

      connection.disconnect()

      expect(source.closed).toBe(true)
      expect(source.listenedEvents()).toEqual([])
      expect(states).toEqual(['disconnected'])
      expect(connection.getState()).toBe('disconnected')
      expect(connection.isConnected()).toBe(false)
      expect(connection.getClientId()).toBeUndefined()
    })

    it('rejects pending joins, naming the teardown', async () => {
      const { connection } = await openConnected()
      const join = connection.joinRoom('private:other')
      connection.disconnect()
      await expect(join).rejects.toThrow(
        'Connection disconnected before join for room "private:other" was confirmed',
      )
    })

    it('clears rooms, presence, handlers and buffered events', async () => {
      const { connection, source } = await open()
      void connection.joinRoom('a')
      connection.send('one', 1)
      connection.on('tick', vi.fn())
      connection.onPresenceChange(vi.fn())
      connection.onReconnect(vi.fn())
      connection.onStateChange(vi.fn())
      source.handshake('client-1')
      connection._setPresence('a', [{ clientId: 'x' }])

      connection.disconnect()

      expect(connection._getJoinedRooms().size).toBe(0)
      expect(connection.getPresence('a')).toEqual([])
      expect(connection._getEventHandlers().size).toBe(0)
      expect(connection._getPresenceChangeHandlers()).toEqual([])
      expect(connection._getReconnectHandlers()).toEqual([])
      expect(connection._getStateChangeHandlers()).toEqual([])
      expect(connection._getBufferedEvents()).toEqual([])
    })

    it('cancels a scheduled reconnect', async () => {
      vi.useFakeTimers()
      const { connection, source } = await openConnected()
      source.fail()
      connection.disconnect()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(FakeEventSource.instances).toHaveLength(1)
    })

    it('aborts the POST in flight without reporting it as a failure', async () => {
      const onError = vi.fn()
      let signal: AbortSignal | undefined
      mockFetch.mockImplementation(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            signal = init?.signal ?? undefined
            signal?.addEventListener('abort', () => {
              reject(new DOMException('This operation was aborted', 'AbortError'))
            })
          }),
      )
      const { connection } = await openConnected({ onError })
      connection.send('one', 1)
      connection.send('two', 2)
      await settle()

      connection.disconnect()
      await settle()

      expect(signal?.aborted).toBe(true)
      expect(onError).not.toHaveBeenCalled()
      // 'two' was never sent.
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('is terminal: later joins are refused, later sends dropped, a second call is a no-op', async () => {
      const { connection } = await openConnected()
      connection.disconnect()

      await expect(connection.joinRoom('a')).rejects.toThrow('the connection is closed')
      connection.send('ping', 1)
      connection.sendTo('a', 'ping', 1)
      await settle()
      expect(mockFetch).not.toHaveBeenCalled()
      expect(connection._getBufferedEvents()).toEqual([])
      expect(() => connection.disconnect()).not.toThrow()
      expect(FakeEventSource.instances).toHaveLength(1)
    })

    it('a refused fire-and-forget join does not raise an unhandled rejection', async () => {
      const unhandled = vi.fn()
      process.on('unhandledRejection', unhandled)
      try {
        const { connection } = await openConnected()
        connection.disconnect()
        void connection.joinRoom('a')
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(unhandled).not.toHaveBeenCalled()
      } finally {
        process.off('unhandledRejection', unhandled)
      }
    })
  })

  describe('introspection hooks', () => {
    it('expose the connect arguments and config as copies', async () => {
      const options = { reconnectDelay: 250, auth: { token: 'abc' } }
      const { connection } = await open({ path: '/events' }, options, 'https://api.example.com')
      expect(connection._getUrl()).toBe('https://api.example.com')
      expect(connection._getOptions()).toEqual(options)
      expect(connection._getOptions()).not.toBe(options)
      expect(connection._getConfig()).toEqual({ path: '/events', eventSource: FakeEventSource })
    })

    it('_setState overrides the local state and notifies handlers once per change', async () => {
      const { connection } = await open()
      const states: ConnectionState[] = []
      connection.onStateChange((state) => states.push(state))
      connection._setState('reconnecting')
      connection._setState('reconnecting')
      connection._setState('connected')
      expect(states).toEqual(['reconnecting', 'connected'])
      expect(connection.isConnected()).toBe(true)
    })

    it('_confirmJoin and _confirmLeave run the protocol handlers', async () => {
      const { connection } = await openConnected()
      const join = connection.joinRoom('a')
      connection._confirmJoin('a')
      await expect(join).resolves.toBeUndefined()
      connection._setPresence('a', [{ clientId: 'x' }])

      connection._confirmLeave('a')
      expect(connection._getJoinedRooms().has('a')).toBe(false)
      expect(connection.getPresence('a')).toEqual([])
    })

    it('return copies of the handler collections', async () => {
      const { connection } = await open()
      const handler = vi.fn()
      connection.on('tick', handler)
      connection.onPresenceChange(handler)
      connection.onReconnect(handler)
      connection.onStateChange(handler)

      connection._getEventHandlers().clear()
      connection._getPresenceChangeHandlers().length = 0
      connection._getReconnectHandlers().length = 0
      connection._getStateChangeHandlers().length = 0
      connection._getJoinedRooms().add('never')

      expect(connection._getEventHandlers().get('tick')?.has(handler)).toBe(true)
      expect(connection._getPresenceChangeHandlers()).toEqual([handler])
      expect(connection._getReconnectHandlers()).toEqual([handler])
      expect(connection._getStateChangeHandlers()).toEqual([handler])
      expect(connection._getJoinedRooms().has('never')).toBe(false)
    })
  })
})
