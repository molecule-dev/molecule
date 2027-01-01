import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  ConnectionOptions,
  ConnectionState,
  PresenceInfo,
  RealtimeClientProvider,
} from '@molecule/app-realtime'

import { createWsProvider, provider, WS_DEFAULT_PATH } from '../provider.js'
import type {
  WebSocketConstructor,
  WebSocketEventLike,
  WebSocketEventType,
  WebSocketLike,
  WsConfig,
  WsConnection,
} from '../types.js'

// ---------------------------------------------------------------------------
// WebSocket fake — a controllable stand-in for the global `WebSocket`
// ---------------------------------------------------------------------------

/** Listener signature of the fake socket. */
type Listener = (event: WebSocketEventLike) => void

/** A parsed outgoing frame. */
interface SentFrame {
  event: string
  data?: unknown
  room?: string
}

/**
 * Controllable fake for the standard WebSocket: records constructor
 * arguments, outgoing frames and close calls, and lets tests fire the
 * socket's lifecycle and incoming frames.
 */
class FakeWebSocket implements WebSocketLike {
  /** Every socket constructed since the last reset, in order. */
  static instances: FakeWebSocket[] = []
  /** When set, the next construction throws it (then it is cleared). */
  static failNext: unknown

  readonly url: string
  readonly protocols: string | string[] | undefined
  /** How many arguments the constructor was called with. */
  readonly argumentCount: number
  readyState = 0
  /** Every outgoing text frame, in order. */
  sent: string[] = []
  closeCalls: Array<{ code: number | undefined; reason: string | undefined }> = []
  private readonly listeners = new Map<string, Set<Listener>>()

  constructor(url: string, protocols?: string | string[]) {
    const failure = FakeWebSocket.failNext
    if (failure !== undefined) {
      FakeWebSocket.failNext = undefined
      throw failure
    }
    this.url = url
    this.protocols = protocols
    this.argumentCount = arguments.length
    FakeWebSocket.instances.push(this)
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason })
    this.readyState = 3
  }

  addEventListener(type: WebSocketEventType, listener: Listener): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: WebSocketEventType, listener: Listener): void {
    this.listeners.get(type)?.delete(listener)
  }

  // -- test controls --

  /** How many listeners are registered for an event. */
  listenerCount(type: WebSocketEventType): number {
    return this.listeners.get(type)?.size ?? 0
  }

  /** Every outgoing frame, parsed. */
  frames(): SentFrame[] {
    return this.sent.map((text) => JSON.parse(text) as SentFrame)
  }

  /** Simulates the socket opening. */
  fireOpen(): void {
    this.readyState = 1
    this.emit('open', { type: 'open' })
  }

  /** Simulates the socket closing (a drop, or a failed attempt). */
  fireClose(): void {
    this.readyState = 3
    this.emit('close', { type: 'close' })
  }

  /** Simulates the socket's 'error' event. */
  fireError(): void {
    this.emit('error', { type: 'error' })
  }

  /** Simulates an incoming message with arbitrary `data`. */
  fireMessage(data: unknown): void {
    this.emit('message', { type: 'message', data })
  }

  /** Simulates an incoming `{ event, data }` frame from the server. */
  fireFrame(event: string, data?: unknown): void {
    this.fireMessage(JSON.stringify({ event, data }))
  }

  private emit(type: WebSocketEventType, event: WebSocketEventLike): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event)
    }
  }
}

/** The most recently constructed fake socket. */
function lastSocket(): FakeWebSocket {
  const socket = FakeWebSocket.instances.at(-1)
  if (!socket) throw new Error('no WebSocket was constructed')
  return socket
}

/** Opens a connection through a fresh provider and returns it with its socket. */
async function createConnection(
  options: { url?: string; connectionOptions?: ConnectionOptions; config?: WsConfig } = {},
): Promise<{ conn: WsConnection; socket: FakeWebSocket }> {
  const wsProvider = createWsProvider(options.config)
  const conn = (await wsProvider.connect(
    options.url ?? '/',
    options.connectionOptions,
  )) as WsConnection
  return { conn, socket: lastSocket() }
}

/** Resolves to the error a promise rejects with, failing if it resolves. */
async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  const outcome = await promise.then(
    () => undefined,
    (error: unknown) => error,
  )
  if (!(outcome instanceof Error)) throw new Error('expected the promise to reject with an Error')
  return outcome
}

describe('@molecule/app-realtime-ws', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.useFakeTimers()
    FakeWebSocket.instances = []
    FakeWebSocket.failNext = undefined
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.stubGlobal('location', { protocol: 'https:', host: 'app.example.com' })
    // No jitter unless a test asks for it: every delay is its computed value.
    vi.spyOn(Math, 'random').mockReturnValue(0)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe('provider conformance', () => {
    it('exports a typed provider with connect method', () => {
      const typed: RealtimeClientProvider = provider
      expect(typeof typed.connect).toBe('function')
    })

    it('createWsProvider returns a RealtimeClientProvider', () => {
      const typed: RealtimeClientProvider = createWsProvider({ path: '/live' })
      expect(Object.keys(typed)).toEqual(['connect'])
      expect(typeof typed.connect).toBe('function')
    })

    it('the default provider connects with the default configuration', async () => {
      const conn = (await provider.connect('/')) as WsConnection
      expect(lastSocket().url).toBe('wss://app.example.com/realtime')
      expect(conn._getConfig()).toEqual({})
      conn.disconnect()
    })

    it('connect returns a promise resolving to a RealtimeConnection', async () => {
      const { conn } = await createConnection()
      expect(typeof conn.joinRoom).toBe('function')
      expect(typeof conn.leaveRoom).toBe('function')
      expect(typeof conn.send).toBe('function')
      expect(typeof conn.sendTo).toBe('function')
      expect(typeof conn.on).toBe('function')
      expect(typeof conn.off).toBe('function')
      expect(typeof conn.getPresence).toBe('function')
      expect(typeof conn.onPresenceChange).toBe('function')
      expect(typeof conn.disconnect).toBe('function')
      expect(typeof conn.isConnected).toBe('function')
      expect(typeof conn.getState).toBe('function')
      expect(typeof conn.onReconnect).toBe('function')
      expect(typeof conn.onStateChange).toBe('function')
    })

    it('exports the default endpoint path', () => {
      expect(WS_DEFAULT_PATH).toBe('/realtime')
    })

    it('accepts the runtime WebSocket as webSocketImpl (type-level)', () => {
      const runtimeConstructor: WebSocketConstructor = WebSocket
      expect(runtimeConstructor).toBe(FakeWebSocket)
    })
  })

  describe('URL convention', () => {
    it("connect('') is same-origin on the default path, wss for an https page", async () => {
      const { socket } = await createConnection({ url: '' })
      expect(socket.url).toBe('wss://app.example.com/realtime')
    })

    it("connect('/') is same-origin on the default path, ws for an http page", async () => {
      vi.stubGlobal('location', { protocol: 'http:', host: 'localhost:5173' })
      const { socket } = await createConnection({ url: '/' })
      expect(socket.url).toBe('ws://localhost:5173/realtime')
    })

    it('config.path replaces the default path', async () => {
      const { socket } = await createConnection({ config: { path: '/api/live' } })
      expect(socket.url).toBe('wss://app.example.com/api/live')
    })

    it('config.baseUrl replaces the page origin (https connects as wss)', async () => {
      const { socket } = await createConnection({ config: { baseUrl: 'https://api.example.com' } })
      expect(socket.url).toBe('wss://api.example.com/realtime')
    })

    it('config.baseUrl may be an http or ws origin', async () => {
      const viaHttp = await createConnection({ config: { baseUrl: 'http://localhost:4000' } })
      expect(viaHttp.socket.url).toBe('ws://localhost:4000/realtime')
      const viaWs = await createConnection({ config: { baseUrl: 'ws://localhost:4000' } })
      expect(viaWs.socket.url).toBe('ws://localhost:4000/realtime')
    })

    it('a relative URL resolves against the base', async () => {
      const { socket } = await createConnection({ url: '/rooms/live?v=2' })
      expect(socket.url).toBe('wss://app.example.com/rooms/live?v=2')
    })

    it('an absolute ws:// or wss:// URL is used as given', async () => {
      const plain = await createConnection({ url: 'ws://localhost:4000' })
      expect(plain.socket.url).toBe('ws://localhost:4000/')
      const secure = await createConnection({ url: 'wss://api.example.com/socket' })
      expect(secure.socket.url).toBe('wss://api.example.com/socket')
    })

    it('an absolute http(s) URL connects as ws(s)', async () => {
      const plain = await createConnection({ url: 'http://localhost:4000/live' })
      expect(plain.socket.url).toBe('ws://localhost:4000/live')
      const secure = await createConnection({ url: 'https://api.example.com/live' })
      expect(secure.socket.url).toBe('wss://api.example.com/live')
    })

    it('drops a #fragment (a WebSocket URL may not have one)', async () => {
      const { socket } = await createConnection({ url: 'wss://api.example.com/live#section' })
      expect(socket.url).toBe('wss://api.example.com/live')
    })

    it('works without a page origin when the URL is absolute', async () => {
      vi.stubGlobal('location', undefined)
      const { socket } = await createConnection({ url: 'wss://api.example.com/live' })
      expect(socket.url).toBe('wss://api.example.com/live')
    })

    it('works without a page origin when baseUrl is configured', async () => {
      vi.stubGlobal('location', undefined)
      const { socket } = await createConnection({ config: { baseUrl: 'https://api.example.com' } })
      expect(socket.url).toBe('wss://api.example.com/realtime')
    })

    it('rejects a relative URL when there is no page origin and no baseUrl', async () => {
      vi.stubGlobal('location', undefined)
      const error = await rejectionOf(createWsProvider().connect('/'))
      expect(error.message).toContain('cannot resolve the relative URL "/realtime"')
      expect(error.message).toContain('baseUrl')
      expect(FakeWebSocket.instances).toHaveLength(0)
    })

    it('treats a page without a network host (file://) as having no origin', async () => {
      vi.stubGlobal('location', { protocol: 'file:', host: '' })
      const error = await rejectionOf(createWsProvider().connect('/'))
      expect(error.message).toContain('no page origin')
    })

    it('rejects a URL with an unsupported scheme', async () => {
      const error = await rejectionOf(createWsProvider().connect('ftp://files.example.com/live'))
      expect(error.message).toContain('only ws://, wss://, http:// and https:// URLs are supported')
      expect(FakeWebSocket.instances).toHaveLength(0)
    })

    it('rejects an invalid URL without repeating a credential it carries', async () => {
      const error = await rejectionOf(
        createWsProvider().connect('wss://exa mple.com/?token=url-credential-value'),
      )
      expect(error.message).toContain('is not a valid URL')
      expect(error.message).not.toContain('url-credential-value')
      expect(FakeWebSocket.instances).toHaveLength(0)
    })
  })

  describe('auth', () => {
    it('sends ConnectionOptions.auth as query parameters', async () => {
      const { socket } = await createConnection({
        connectionOptions: { auth: { token: 'abc 123', userId: 42, admin: false } },
      })
      const url = new URL(socket.url)
      expect(url.origin + url.pathname).toBe('wss://app.example.com/realtime')
      expect(url.searchParams.get('token')).toBe('abc 123')
      expect(url.searchParams.get('userId')).toBe('42')
      expect(url.searchParams.get('admin')).toBe('false')
      expect(socket.url).toBe(
        'wss://app.example.com/realtime?token=abc%20123&userId=42&admin=false',
      )
    })

    it('sends objects as JSON and skips values with no text form', async () => {
      const { socket } = await createConnection({
        connectionOptions: {
          auth: {
            scope: { rooms: ['a', 'b'] },
            big: 10n,
            none: null,
            missing: undefined,
            fn: () => 'x',
            sym: Symbol('s'),
          },
        },
      })
      const url = new URL(socket.url)
      expect([...url.searchParams.keys()]).toEqual(['scope', 'big'])
      expect(url.searchParams.get('scope')).toBe('{"rooms":["a","b"]}')
      expect(url.searchParams.get('big')).toBe('10')
    })

    it('appends auth to a query the URL already has', async () => {
      const { socket } = await createConnection({
        url: '/live?v=2',
        connectionOptions: { auth: { token: 't' } },
      })
      expect(socket.url).toBe('wss://app.example.com/live?v=2&token=t')
    })

    it('adds no separator after a bare ?', async () => {
      const { socket } = await createConnection({
        url: 'wss://api.example.com/live?',
        connectionOptions: { auth: { token: 't' } },
      })
      expect(socket.url).toBe('wss://api.example.com/live?token=t')
    })

    it('adds no query for an empty auth payload', async () => {
      const { socket } = await createConnection({ connectionOptions: { auth: {} } })
      expect(socket.url).toBe('wss://app.example.com/realtime')
    })

    it('reads auth again on every reconnect attempt', async () => {
      const auth: Record<string, unknown> = { token: 'first' }
      const { socket } = await createConnection({ connectionOptions: { auth } })
      expect(socket.url).toBe('wss://app.example.com/realtime?token=first')
      socket.fireOpen()
      auth.token = 'second'
      socket.fireClose()
      vi.advanceTimersToNextTimer()
      expect(lastSocket()).not.toBe(socket)
      expect(lastSocket().url).toBe('wss://app.example.com/realtime?token=second')
    })

    it('_getUrl never exposes the auth query', async () => {
      const { conn } = await createConnection({
        url: '/live',
        connectionOptions: { auth: { token: 'secret-token' } },
      })
      expect(conn._getUrl()).toBe('/live')
    })
  })

  describe('WebSocket implementation', () => {
    it('rejects when the runtime has no WebSocket and none is configured', async () => {
      vi.stubGlobal('WebSocket', undefined)
      const error = await rejectionOf(createWsProvider().connect('/'))
      expect(error.message).toContain('needs a WebSocket implementation')
      expect(error.message).toContain('webSocketImpl')
    })

    it('uses config.webSocketImpl instead of the global', async () => {
      vi.stubGlobal('WebSocket', undefined)
      const { socket } = await createConnection({ config: { webSocketImpl: FakeWebSocket } })
      expect(socket.url).toBe('wss://app.example.com/realtime')
    })

    it('looks the global WebSocket up at connect time, not at provider creation', async () => {
      vi.stubGlobal('WebSocket', undefined)
      const wsProvider = createWsProvider()
      vi.stubGlobal('WebSocket', FakeWebSocket)
      await wsProvider.connect('/')
      expect(FakeWebSocket.instances).toHaveLength(1)
    })

    it('constructs the socket with the URL only when no protocols are configured', async () => {
      const { socket } = await createConnection()
      expect(socket.argumentCount).toBe(1)
      expect(socket.protocols).toBeUndefined()
    })

    it('passes config.protocols as the second constructor argument', async () => {
      const { socket } = await createConnection({ config: { protocols: ['molecule.v1'] } })
      expect(socket.argumentCount).toBe(2)
      expect(socket.protocols).toEqual(['molecule.v1'])
    })

    it('rejects when the runtime refuses the URL, without repeating the auth query', async () => {
      const refusal = new Error(
        "The URL 'wss://app.example.com/realtime?token=secret-token' is invalid.",
      )
      refusal.name = 'SyntaxError'
      FakeWebSocket.failNext = refusal
      const error = await rejectionOf(
        createWsProvider().connect('/', { auth: { token: 'secret-token' } }),
      )
      expect(error.message).toBe(
        '@molecule/app-realtime-ws could not open a WebSocket to "wss://app.example.com/realtime" (SyntaxError).',
      )
      expect(error.message).not.toContain('secret-token')
    })

    it('reports a non-Error thrown by the constructor by its type', async () => {
      // A non-Error throw, as a misbehaving polyfill might produce.
      FakeWebSocket.failNext = 'boom'
      const error = await rejectionOf(createWsProvider().connect('/'))
      expect(error.message).toBe(
        '@molecule/app-realtime-ws could not open a WebSocket to "wss://app.example.com/realtime" (string).',
      )
    })
  })

  describe('connection state', () => {
    it("starts in 'connecting' state without blocking on the server", async () => {
      const { conn } = await createConnection()
      expect(conn.getState()).toBe('connecting')
      expect(conn.isConnected()).toBe(false)
    })

    it("transitions to 'connected' on socket open and notifies handlers", async () => {
      const { conn, socket } = await createConnection()
      const handler = vi.fn()
      conn.onStateChange(handler)
      socket.fireOpen()
      expect(conn.getState()).toBe('connected')
      expect(conn.isConnected()).toBe(true)
      expect(handler).toHaveBeenCalledWith('connected')
    })

    it("transitions to 'reconnecting' on a drop when autoReconnect is on (default)", async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      socket.fireClose()
      expect(conn.getState()).toBe('reconnecting')
      expect(conn.isConnected()).toBe(false)
    })

    it("transitions to 'disconnected' on a drop when autoReconnect is off", async () => {
      const { conn, socket } = await createConnection({
        connectionOptions: { autoReconnect: false },
      })
      socket.fireOpen()
      socket.fireClose()
      expect(conn.getState()).toBe('disconnected')
      vi.advanceTimersByTime(120_000)
      expect(FakeWebSocket.instances).toHaveLength(1)
    })

    it("stays 'connecting' while the first connection is still being retried", async () => {
      const { conn, socket } = await createConnection()
      const states: ConnectionState[] = []
      const onReconnect = vi.fn()
      conn.onStateChange((state) => states.push(state))
      conn.onReconnect(onReconnect)

      socket.fireError()
      socket.fireClose()
      expect(conn.getState()).toBe('connecting')
      vi.advanceTimersToNextTimer()
      lastSocket().fireOpen()

      expect(states).toEqual(['connected'])
      // The first successful open is a connect, not a reconnect.
      expect(onReconnect).not.toHaveBeenCalled()
    })

    it("transitions to 'disconnected' when all reconnection attempts fail", async () => {
      const { conn, socket } = await createConnection({ connectionOptions: { maxRetries: 3 } })
      socket.fireOpen()
      socket.fireClose()
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        expect(conn.getState()).toBe('reconnecting')
        vi.advanceTimersToNextTimer()
        expect(FakeWebSocket.instances).toHaveLength(1 + attempt)
        lastSocket().fireClose()
      }
      expect(conn.getState()).toBe('disconnected')
      vi.advanceTimersByTime(600_000)
      expect(FakeWebSocket.instances).toHaveLength(4)
    })

    it('makes exactly maxRetries attempts by default (10) before giving up', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      socket.fireClose()
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        vi.advanceTimersToNextTimer()
        lastSocket().fireClose()
      }
      expect(conn.getState()).toBe('disconnected')
      expect(FakeWebSocket.instances).toHaveLength(11)
    })

    it('gives up at once on a failed first connection when autoReconnect is off', async () => {
      const { conn, socket } = await createConnection({
        connectionOptions: { autoReconnect: false },
      })
      socket.fireClose()
      expect(conn.getState()).toBe('disconnected')
    })

    it('completes the connecting→connected→reconnecting→connected cycle', async () => {
      const { conn, socket } = await createConnection()
      const states: ConnectionState[] = []
      conn.onStateChange((state) => states.push(state))
      socket.fireOpen()
      socket.fireClose()
      vi.advanceTimersToNextTimer()
      lastSocket().fireOpen()
      expect(states).toEqual(['connected', 'reconnecting', 'connected'])
    })

    it('onStateChange does not fire when state is unchanged', async () => {
      const { conn } = await createConnection()
      const handler = vi.fn()
      conn.onStateChange(handler)
      conn._setState('connecting')
      expect(handler).not.toHaveBeenCalled()
    })

    it("a socket 'error' event alone changes nothing (the close that follows does)", async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      socket.fireError()
      expect(conn.getState()).toBe('connected')
      expect(FakeWebSocket.instances).toHaveLength(1)
    })
  })

  describe('reconnect backoff', () => {
    it('doubles the delay per failed attempt up to the 30s cap', async () => {
      const { socket } = await createConnection({ connectionOptions: { maxRetries: 8 } })
      socket.fireOpen()
      socket.fireClose()
      const expectedDelays = [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]
      let count = 1
      for (const delay of expectedDelays) {
        vi.advanceTimersByTime(delay - 1)
        expect(FakeWebSocket.instances).toHaveLength(count)
        vi.advanceTimersByTime(1)
        count += 1
        expect(FakeWebSocket.instances).toHaveLength(count)
        lastSocket().fireClose()
      }
    })

    it('shortens each delay by a random share (jitter 0.5 → 50%–100% of the delay)', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(1)
      const { socket } = await createConnection()
      socket.fireOpen()
      socket.fireClose()
      vi.advanceTimersByTime(499)
      expect(FakeWebSocket.instances).toHaveLength(1)
      vi.advanceTimersByTime(1)
      expect(FakeWebSocket.instances).toHaveLength(2)
    })

    it('jitter: 0 keeps the computed delay whatever the random draw', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.9)
      const { socket } = await createConnection({ config: { jitter: 0 } })
      socket.fireOpen()
      socket.fireClose()
      vi.advanceTimersByTime(999)
      expect(FakeWebSocket.instances).toHaveLength(1)
      vi.advanceTimersByTime(1)
      expect(FakeWebSocket.instances).toHaveLength(2)
    })

    it('jitter above 1 is treated as 1 (never a negative delay)', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5)
      const { socket } = await createConnection({ config: { jitter: 7 } })
      socket.fireOpen()
      socket.fireClose()
      vi.advanceTimersByTime(499)
      expect(FakeWebSocket.instances).toHaveLength(1)
      vi.advanceTimersByTime(1)
      expect(FakeWebSocket.instances).toHaveLength(2)
    })

    it('honors reconnectDelay, backoffFactor and maxReconnectDelay', async () => {
      const { socket } = await createConnection({
        connectionOptions: { reconnectDelay: 100 },
        config: { backoffFactor: 3, maxReconnectDelay: 500 },
      })
      socket.fireOpen()
      socket.fireClose()
      let count = 1
      for (const delay of [100, 300, 500, 500]) {
        vi.advanceTimersByTime(delay - 1)
        expect(FakeWebSocket.instances).toHaveLength(count)
        vi.advanceTimersByTime(1)
        count += 1
        expect(FakeWebSocket.instances).toHaveLength(count)
        lastSocket().fireClose()
      }
    })

    it('a backoffFactor below 1 is treated as 1 (constant delay)', async () => {
      const { socket } = await createConnection({ config: { backoffFactor: 0.1 } })
      socket.fireOpen()
      socket.fireClose()
      vi.advanceTimersByTime(1000)
      expect(FakeWebSocket.instances).toHaveLength(2)
      lastSocket().fireClose()
      vi.advanceTimersByTime(999)
      expect(FakeWebSocket.instances).toHaveLength(2)
      vi.advanceTimersByTime(1)
      expect(FakeWebSocket.instances).toHaveLength(3)
    })

    it('keeps a reconnectDelay above the cap as the delay', async () => {
      const { socket } = await createConnection({
        connectionOptions: { reconnectDelay: 60_000 },
      })
      socket.fireOpen()
      socket.fireClose()
      vi.advanceTimersByTime(59_999)
      expect(FakeWebSocket.instances).toHaveLength(1)
      vi.advanceTimersByTime(1)
      expect(FakeWebSocket.instances).toHaveLength(2)
    })

    it('reconnectDelay: 0 retries without waiting, even with unlimited retries', async () => {
      const { socket } = await createConnection({
        connectionOptions: { reconnectDelay: 0, maxRetries: Infinity },
      })
      socket.fireOpen()
      socket.fireClose()
      for (let attempt = 1; attempt <= 25; attempt += 1) {
        vi.advanceTimersByTime(0)
        expect(FakeWebSocket.instances).toHaveLength(1 + attempt)
        lastSocket().fireClose()
      }
    })

    it('falls back to the defaults for unusable numbers', async () => {
      const { conn, socket } = await createConnection({
        connectionOptions: { reconnectDelay: Number.NaN, maxRetries: -1 },
        config: { maxReconnectDelay: Number.POSITIVE_INFINITY, backoffFactor: Number.NaN },
      })
      socket.fireOpen()
      socket.fireClose()
      vi.advanceTimersByTime(999)
      expect(FakeWebSocket.instances).toHaveLength(1)
      vi.advanceTimersByTime(1)
      expect(FakeWebSocket.instances).toHaveLength(2)
      lastSocket().fireClose()
      vi.advanceTimersByTime(2000)
      expect(FakeWebSocket.instances).toHaveLength(3)
      expect(conn.getState()).toBe('reconnecting')
    })

    it('starts the backoff over after a successful reconnect', async () => {
      const { socket } = await createConnection()
      socket.fireOpen()
      socket.fireClose()
      vi.advanceTimersByTime(1000)
      lastSocket().fireClose()
      vi.advanceTimersByTime(2000)
      expect(FakeWebSocket.instances).toHaveLength(3)
      lastSocket().fireOpen()
      lastSocket().fireClose()
      vi.advanceTimersByTime(999)
      expect(FakeWebSocket.instances).toHaveLength(3)
      vi.advanceTimersByTime(1)
      expect(FakeWebSocket.instances).toHaveLength(4)
    })

    it('maxRetries: 0 never retries', async () => {
      const { conn, socket } = await createConnection({ connectionOptions: { maxRetries: 0 } })
      socket.fireOpen()
      socket.fireClose()
      expect(conn.getState()).toBe('disconnected')
      vi.advanceTimersByTime(120_000)
      expect(FakeWebSocket.instances).toHaveLength(1)
    })

    it('maxRetries: Infinity keeps retrying', async () => {
      const { conn, socket } = await createConnection({
        connectionOptions: { maxRetries: Infinity },
      })
      socket.fireOpen()
      socket.fireClose()
      for (let attempt = 1; attempt <= 40; attempt += 1) {
        vi.advanceTimersToNextTimer()
        lastSocket().fireClose()
      }
      expect(conn.getState()).toBe('reconnecting')
      expect(FakeWebSocket.instances).toHaveLength(41)
    })

    it('counts an attempt the runtime refuses to open as failed and keeps going', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      socket.fireClose()
      FakeWebSocket.failNext = new Error('refused')
      vi.advanceTimersByTime(1000)
      // The refused attempt constructed nothing; the next one is scheduled.
      expect(FakeWebSocket.instances).toHaveLength(1)
      expect(conn.getState()).toBe('reconnecting')
      vi.advanceTimersByTime(2000)
      expect(FakeWebSocket.instances).toHaveLength(2)
      lastSocket().fireOpen()
      expect(conn.getState()).toBe('connected')
    })
  })

  describe('connect timeout', () => {
    it('abandons a socket still connecting after connectTimeout and retries', async () => {
      const { conn, socket } = await createConnection()
      vi.advanceTimersByTime(19_999)
      expect(socket.closeCalls).toHaveLength(0)
      vi.advanceTimersByTime(1)
      expect(socket.closeCalls).toEqual([{ code: undefined, reason: undefined }])
      expect(conn.getState()).toBe('connecting')
      vi.advanceTimersByTime(1000)
      expect(FakeWebSocket.instances).toHaveLength(2)
    })

    it('ignores late events from an abandoned socket', async () => {
      const { conn, socket } = await createConnection({ config: { connectTimeout: 50 } })
      vi.advanceTimersByTime(50)
      expect(socket.listenerCount('open')).toBe(0)
      expect(socket.listenerCount('message')).toBe(0)
      expect(socket.listenerCount('close')).toBe(0)
      // The 'error' listener stays so an emitter-based socket cannot throw.
      expect(socket.listenerCount('error')).toBe(1)
      socket.fireOpen()
      socket.fireClose()
      expect(conn.getState()).toBe('connecting')
      vi.advanceTimersByTime(1000)
      expect(FakeWebSocket.instances).toHaveLength(2)
    })

    it('does not fire once the socket has opened', async () => {
      const { conn, socket } = await createConnection({ config: { heartbeatInterval: 0 } })
      socket.fireOpen()
      vi.advanceTimersByTime(60_000)
      expect(socket.closeCalls).toHaveLength(0)
      expect(conn.getState()).toBe('connected')
    })

    it('connectTimeout: 0 waits for the runtime', async () => {
      const { conn, socket } = await createConnection({ config: { connectTimeout: 0 } })
      vi.advanceTimersByTime(600_000)
      expect(socket.closeCalls).toHaveLength(0)
      expect(conn.getState()).toBe('connecting')
      expect(FakeWebSocket.instances).toHaveLength(1)
    })

    it('survives a runtime that throws when closing an abandoned socket', async () => {
      const { conn, socket } = await createConnection({ config: { connectTimeout: 50 } })
      socket.close = (): void => {
        throw new Error('InvalidStateError')
      }
      vi.advanceTimersByTime(50)
      expect(conn.getState()).toBe('connecting')
      vi.advanceTimersByTime(1000)
      expect(FakeWebSocket.instances).toHaveLength(2)
    })
  })

  describe('rooms — join', () => {
    it("sends 'molecule:join' and resolves on 'molecule:joined'", async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const join = conn.joinRoom('channel:general')
      expect(socket.frames()).toEqual([
        { event: 'molecule:join', data: { room: 'channel:general' } },
      ])
      socket.fireFrame('molecule:joined', { room: 'channel:general' })
      await expect(join).resolves.toBeUndefined()
      expect(conn._getJoinedRooms().has('channel:general')).toBe(true)
    })

    it("rejects with the server's reason on 'molecule:join-denied'", async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const join = conn.joinRoom('private:1')
      socket.fireFrame('molecule:join-denied', { room: 'private:1', reason: 'denied' })
      await expect(join).rejects.toThrow('denied')
      expect(conn._getJoinedRooms().has('private:1')).toBe(false)
    })

    it('redacts credentials retained in a join-denied diagnostic', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const join = conn.joinRoom('room-1')
      socket.fireFrame('molecule:join-denied', {
        room: 'room-1',
        reason: '/callback?token=websocket-denial-credential&safe=1',
      })
      const failure = await rejectionOf(join)
      expect(failure.message).toBe('/callback?token=[REDACTED]&safe=1')
      expect(failure.message).not.toContain('websocket-denial-credential')
    })

    it('rejects with a default message when the denial has no reason', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const join = conn.joinRoom('room-1')
      socket.fireFrame('molecule:join-denied', { room: 'room-1' })
      await expect(join).rejects.toThrow('Join denied for room "room-1"')
    })

    it("matches the server's empty-room denial of joinRoom('')", async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const join = conn.joinRoom('')
      // What @molecule/api-realtime-ws answers to a join with no room name.
      socket.fireFrame('molecule:join-denied', { room: '', reason: 'invalid payload' })
      await expect(join).rejects.toThrow('invalid payload')
    })

    it('defers the join while disconnected and sends it on open', async () => {
      const { conn, socket } = await createConnection()
      let settled = false
      const join = conn.joinRoom('room-1').then(() => {
        settled = true
      })
      expect(socket.sent).toHaveLength(0)
      await Promise.resolve()
      expect(settled).toBe(false)

      socket.fireOpen()
      expect(socket.frames()).toEqual([{ event: 'molecule:join', data: { room: 'room-1' } }])
      socket.fireFrame('molecule:joined', { room: 'room-1' })
      await join
      expect(settled).toBe(true)
    })

    it('returns the same pending promise for a duplicate join and does not re-send', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const first = conn.joinRoom('room-1')
      const second = conn.joinRoom('room-1')
      expect(second).toBe(first)
      expect(socket.sent).toHaveLength(1)
      socket.fireFrame('molecule:joined', { room: 'room-1' })
      await expect(second).resolves.toBeUndefined()
    })

    it('resolves immediately for an already-confirmed room without re-sending', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const join = conn.joinRoom('room-1')
      socket.fireFrame('molecule:joined', { room: 'room-1' })
      await join
      await expect(conn.joinRoom('room-1')).resolves.toBeUndefined()
      expect(socket.sent).toHaveLength(1)
    })

    it('rejects at once on a connection closed by disconnect()', async () => {
      const { conn } = await createConnection()
      conn.disconnect()
      await expect(conn.joinRoom('room-1')).rejects.toThrow(
        'Cannot join room "room-1": the connection is closed. Open a new one with connect().',
      )
      expect(conn._getJoinedRooms().size).toBe(0)
    })

    it('rejects pending joins, and later ones, once reconnecting has given up', async () => {
      const { conn, socket } = await createConnection({ connectionOptions: { maxRetries: 0 } })
      const pending = conn.joinRoom('room-1')
      socket.fireClose()
      await expect(pending).rejects.toThrow(
        'Connection closed before the join for room "room-1" was confirmed',
      )
      await expect(conn.joinRoom('room-2')).rejects.toThrow('the connection is closed')
    })

    it('ignores protocol frames without a usable room', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const join = conn.joinRoom('room-1')
      let settled = false
      void join.then(() => {
        settled = true
      })
      socket.fireFrame('molecule:joined', { room: 42 })
      socket.fireFrame('molecule:joined', null)
      socket.fireFrame('molecule:joined', 'room-1')
      socket.fireFrame('molecule:join-denied', { reason: 'no room' })
      socket.fireFrame('molecule:left', {})
      socket.fireFrame('molecule:presence', { presence: [] })
      await Promise.resolve()
      expect(settled).toBe(false)
      expect(conn._getJoinedRooms()).toEqual(new Set(['room-1']))
    })
  })

  describe('rooms — leave', () => {
    it("sends 'molecule:leave' when connected and resolves immediately", async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const join = conn.joinRoom('room-1')
      socket.fireFrame('molecule:joined', { room: 'room-1' })
      await join

      await expect(conn.leaveRoom('room-1')).resolves.toBeUndefined()
      expect(socket.frames().at(-1)).toEqual({ event: 'molecule:leave', data: { room: 'room-1' } })
      expect(conn._getJoinedRooms().has('room-1')).toBe(false)
    })

    it('clears local presence for the left room', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      void conn.joinRoom('room-1')
      socket.fireFrame('molecule:joined', { room: 'room-1' })
      socket.fireFrame('molecule:presence', { room: 'room-1', presence: [{ clientId: 'c1' }] })
      expect(conn.getPresence('room-1')).toHaveLength(1)
      await conn.leaveRoom('room-1')
      expect(conn.getPresence('room-1')).toEqual([])
    })

    it('untracks without sending while disconnected', async () => {
      const { conn, socket } = await createConnection()
      void conn.joinRoom('room-1')
      await conn.leaveRoom('room-1')
      expect(socket.sent).toHaveLength(0)
      expect(conn._getJoinedRooms().has('room-1')).toBe(false)
      socket.fireOpen()
      expect(socket.sent).toHaveLength(0)
    })

    it('rejects a still-pending join as cancelled', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const join = conn.joinRoom('room-1')
      await conn.leaveRoom('room-1')
      await expect(join).rejects.toThrow('Join for room "room-1" was cancelled by leaveRoom()')
    })

    it("a 'molecule:left' frame untracks a confirmed room", async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      void conn.joinRoom('room-1')
      socket.fireFrame('molecule:joined', { room: 'room-1' })
      socket.fireFrame('molecule:presence', { room: 'room-1', presence: [{ clientId: 'c1' }] })
      socket.fireFrame('molecule:left', { room: 'room-1' })
      expect(conn._getJoinedRooms().has('room-1')).toBe(false)
      expect(conn.getPresence('room-1')).toEqual([])
    })

    it('leaves again when the server confirms a join the app already cancelled', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const join = conn.joinRoom('room-1')
      await conn.leaveRoom('room-1')
      await expect(join).rejects.toThrow('cancelled')
      // The server acks the leave first (not a member yet), then its join
      // guard resolves and it confirms the join after all.
      socket.fireFrame('molecule:left', { room: 'room-1' })
      socket.fireFrame('molecule:joined', { room: 'room-1' })
      expect(socket.frames()).toEqual([
        { event: 'molecule:join', data: { room: 'room-1' } },
        { event: 'molecule:leave', data: { room: 'room-1' } },
        { event: 'molecule:leave', data: { room: 'room-1' } },
      ])
      expect(conn._getJoinedRooms().has('room-1')).toBe(false)
      // The second leave's own ack and a repeated confirmation change nothing more.
      socket.fireFrame('molecule:left', { room: 'room-1' })
      expect(socket.sent).toHaveLength(3)
    })

    it('keeps a re-requested room through the ack of the earlier leave (join, leave, join)', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const first = conn.joinRoom('room-1')
      await conn.leaveRoom('room-1')
      await expect(first).rejects.toThrow('cancelled')
      const second = conn.joinRoom('room-1')

      socket.fireFrame('molecule:left', { room: 'room-1' })
      expect(conn._getJoinedRooms().has('room-1')).toBe(true)
      socket.fireFrame('molecule:joined', { room: 'room-1' })
      await expect(second).resolves.toBeUndefined()
      expect(conn._getJoinedRooms().has('room-1')).toBe(true)
      // No extra leave was sent: the app wants the room.
      expect(socket.frames().map((frame) => frame.event)).toEqual([
        'molecule:join',
        'molecule:leave',
        'molecule:join',
      ])
    })

    it('forgets a cancelled join when the server denies it', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      void conn.joinRoom('room-1')
      await conn.leaveRoom('room-1')
      socket.fireFrame('molecule:join-denied', { room: 'room-1', reason: 'denied' })
      // A later, unrelated confirmation for the room is a plain server join.
      socket.fireFrame('molecule:joined', { room: 'room-1' })
      expect(conn._getJoinedRooms().has('room-1')).toBe(true)
      expect(socket.frames().filter((frame) => frame.event === 'molecule:leave')).toHaveLength(1)
    })
  })

  describe('messaging', () => {
    it('send puts { event, data } on the wire when connected', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      conn.send('chat', { text: 'hello' })
      expect(socket.sent).toEqual(['{"event":"chat","data":{"text":"hello"}}'])
    })

    it('sendTo puts { event, data, room } on the wire when connected', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      conn.sendTo('room-1', 'chat', { text: 'hi room' })
      expect(socket.sent).toEqual(['{"event":"chat","data":{"text":"hi room"},"room":"room-1"}'])
    })

    it('omits data from the frame when it is undefined', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      conn.send('typing', undefined)
      expect(socket.sent).toEqual(['{"event":"typing"}'])
    })

    it('buffers send/sendTo while disconnected and flushes in order on open', async () => {
      const { conn, socket } = await createConnection()
      conn.send('event-1', { n: 1 })
      conn.sendTo('room-a', 'event-2', { n: 2 })
      conn.send('event-3', { n: 3 })
      expect(socket.sent).toHaveLength(0)
      expect(conn._getBufferedEvents()).toEqual([
        { event: 'event-1', data: { n: 1 } },
        { event: 'event-2', data: { n: 2 }, roomId: 'room-a' },
        { event: 'event-3', data: { n: 3 } },
      ])

      socket.fireOpen()
      expect(socket.frames()).toEqual([
        { event: 'event-1', data: { n: 1 } },
        { event: 'event-2', data: { n: 2 }, room: 'room-a' },
        { event: 'event-3', data: { n: 3 } },
      ])
      expect(conn._getBufferedEvents()).toHaveLength(0)
    })

    it('respects maxBufferSize (overflow is dropped)', async () => {
      const { conn, socket } = await createConnection({ config: { maxBufferSize: 2 } })
      conn.send('e1', {})
      conn.send('e2', {})
      conn.send('e3', {})
      expect(conn._getBufferedEvents().map((buffered) => buffered.event)).toEqual(['e1', 'e2'])
      socket.fireOpen()
      expect(socket.frames().map((frame) => frame.event)).toEqual(['e1', 'e2'])
    })

    it('maxBufferSize: 0 queues nothing but still sends while connected', async () => {
      const { conn, socket } = await createConnection({ config: { maxBufferSize: 0 } })
      conn.send('lost', {})
      socket.fireOpen()
      conn.send('live', {})
      expect(socket.frames().map((frame) => frame.event)).toEqual(['live'])
    })

    it('drops events while disconnected when buffering is disabled', async () => {
      const { conn, socket } = await createConnection({ config: { bufferEvents: false } })
      conn.send('chat', { text: 'lost' })
      conn.sendTo('room-1', 'chat', { text: 'lost too' })
      expect(conn._getBufferedEvents()).toHaveLength(0)
      socket.fireOpen()
      expect(socket.sent).toHaveLength(0)
    })

    it('throws at the call for a payload that is not JSON, connected or not', async () => {
      const circular: Record<string, unknown> = {}
      circular.self = circular
      const { conn, socket } = await createConnection()
      expect(() => conn.send('bad', circular)).toThrow(TypeError)
      expect(conn._getBufferedEvents()).toHaveLength(0)
      socket.fireOpen()
      expect(() => conn.sendTo('room-1', 'bad', circular)).toThrow(TypeError)
      expect(socket.sent).toHaveLength(0)
    })

    it('drops events sent after the connection is closed for good', async () => {
      const { conn } = await createConnection()
      conn.disconnect()
      conn.send('late', {})
      expect(conn._getBufferedEvents()).toHaveLength(0)
    })
  })

  describe('queue hold — events wait for the joins sent before them', () => {
    it('holds events sent while a join is waiting for its answer', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      void conn.joinRoom('room-1')
      conn.sendTo('room-1', 'chat', { n: 1 })
      conn.send('typing', {})
      expect(socket.frames().map((frame) => frame.event)).toEqual(['molecule:join'])
      expect(conn._getBufferedEvents()).toHaveLength(2)

      socket.fireFrame('molecule:joined', { room: 'room-1' })
      expect(socket.frames().map((frame) => frame.event)).toEqual([
        'molecule:join',
        'chat',
        'typing',
      ])
      expect(conn._getBufferedEvents()).toHaveLength(0)
    })

    it('waits for every pending join, then sends immediately again', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      void conn.joinRoom('room-a')
      void conn.joinRoom('room-b')
      conn.send('held', {})
      socket.fireFrame('molecule:joined', { room: 'room-a' })
      expect(socket.frames().map((frame) => frame.event)).not.toContain('held')
      socket.fireFrame('molecule:joined', { room: 'room-b' })
      expect(socket.frames().at(-1)).toEqual({ event: 'held', data: {} })
      conn.send('direct', {})
      expect(socket.frames().at(-1)).toEqual({ event: 'direct', data: {} })
    })

    it('a denied join releases the hold', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const join = conn.joinRoom('private:1')
      conn.send('held', {})
      socket.fireFrame('molecule:join-denied', { room: 'private:1', reason: 'denied' })
      await expect(join).rejects.toThrow('denied')
      expect(socket.frames().at(-1)).toEqual({ event: 'held', data: {} })
    })

    it('leaveRoom releases the hold of the join it cancels', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      void conn.joinRoom('room-1')
      conn.send('held', {})
      await conn.leaveRoom('room-1')
      expect(socket.frames().map((frame) => frame.event)).toEqual([
        'molecule:join',
        'molecule:leave',
        'held',
      ])
    })

    it('sends the queue anyway after sendHoldTimeout (5s) without an answer', async () => {
      const { conn, socket } = await createConnection({ config: { heartbeatInterval: 0 } })
      socket.fireOpen()
      let settled = false
      void conn.joinRoom('room-1').then(() => {
        settled = true
      })
      conn.send('held', {})
      vi.advanceTimersByTime(4999)
      expect(socket.sent).toHaveLength(1)
      vi.advanceTimersByTime(1)
      expect(socket.frames().at(-1)).toEqual({ event: 'held', data: {} })
      // The join itself is still waiting; a late answer still resolves it.
      await Promise.resolve()
      expect(settled).toBe(false)
      socket.fireFrame('molecule:joined', { room: 'room-1' })
      await Promise.resolve()
      expect(settled).toBe(true)
    })

    it('honors a custom sendHoldTimeout', async () => {
      const { conn, socket } = await createConnection({ config: { sendHoldTimeout: 200 } })
      socket.fireOpen()
      void conn.joinRoom('room-1')
      conn.send('held', {})
      vi.advanceTimersByTime(199)
      expect(socket.sent).toHaveLength(1)
      vi.advanceTimersByTime(1)
      expect(socket.sent).toHaveLength(2)
    })

    it('sendHoldTimeout: 0 never holds', async () => {
      const { conn, socket } = await createConnection({ config: { sendHoldTimeout: 0 } })
      socket.fireOpen()
      void conn.joinRoom('room-1')
      conn.send('direct', {})
      expect(socket.frames().map((frame) => frame.event)).toEqual(['molecule:join', 'direct'])
    })

    it('bufferEvents: false never holds', async () => {
      const { conn, socket } = await createConnection({ config: { bufferEvents: false } })
      socket.fireOpen()
      void conn.joinRoom('room-1')
      conn.send('direct', {})
      expect(socket.frames().map((frame) => frame.event)).toEqual(['molecule:join', 'direct'])
    })

    it('a repeated confirmation does not disturb later sends', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      void conn.joinRoom('room-1')
      socket.fireFrame('molecule:joined', { room: 'room-1' })
      socket.fireFrame('molecule:joined', { room: 'room-1' })
      conn.sendTo('room-1', 'chat', {})
      expect(socket.frames().at(-1)).toEqual({ event: 'chat', data: {}, room: 'room-1' })
    })
  })

  describe('incoming events', () => {
    it('dispatches server events to registered handlers', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const handler = vi.fn()
      conn.on('chat', handler)
      socket.fireFrame('chat', { text: 'hello' })
      expect(handler).toHaveBeenCalledWith({ text: 'hello' })
    })

    it('dispatches to multiple handlers', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const first = vi.fn()
      const second = vi.fn()
      conn.on('chat', first)
      conn.on('chat', second)
      socket.fireFrame('chat', 'data')
      expect(first).toHaveBeenCalledWith('data')
      expect(second).toHaveBeenCalledWith('data')
    })

    it('off removes a specific handler', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const kept = vi.fn()
      const removed = vi.fn()
      conn.on('chat', kept)
      conn.on('chat', removed)
      conn.off('chat', removed)
      socket.fireFrame('chat', 'data')
      expect(kept).toHaveBeenCalledWith('data')
      expect(removed).not.toHaveBeenCalled()
    })

    it('off without handler removes all handlers for the event', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const first = vi.fn()
      const second = vi.fn()
      conn.on('chat', first)
      conn.on('chat', second)
      conn.off('chat')
      socket.fireFrame('chat', 'data')
      expect(first).not.toHaveBeenCalled()
      expect(second).not.toHaveBeenCalled()
    })

    it('off cleans up empty handler sets and tolerates unknown events', async () => {
      const { conn } = await createConnection()
      const handler = vi.fn()
      conn.on('chat', handler)
      conn.off('chat', handler)
      conn.off('never-registered', handler)
      expect(conn._getEventHandlers().has('chat')).toBe(false)
    })

    it("reserved 'molecule:*' events never reach app-level handlers", async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const reserved = [
        'molecule:joined',
        'molecule:left',
        'molecule:join-denied',
        'molecule:presence',
        'molecule:ping',
        'molecule:pong',
        'molecule:future-event',
      ]
      const handler = vi.fn()
      for (const event of reserved) conn.on(event, handler)
      for (const event of reserved) socket.fireFrame(event, { room: 'room-1' })
      expect(handler).not.toHaveBeenCalled()
    })

    it("treats a frame without an event name as a 'message' event", async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const handler = vi.fn()
      conn.on('message', handler)
      socket.fireMessage(JSON.stringify({ data: { n: 1 } }))
      expect(handler).toHaveBeenCalledWith({ n: 1 })
    })

    it('ignores frames that are not a JSON object with a usable event name', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const handler = vi.fn()
      conn.on('message', handler)
      conn.on('chat', handler)
      socket.fireMessage('not json')
      socket.fireMessage('null')
      socket.fireMessage('42')
      socket.fireMessage('"chat"')
      socket.fireMessage('[{"event":"chat"}]')
      socket.fireMessage('{"event":42,"data":1}')
      socket.fireMessage('{"event":"","data":1}')
      socket.fireMessage('{"event":null,"data":1}')
      expect(handler).not.toHaveBeenCalled()
      expect(conn.getState()).toBe('connected')
    })

    it('ignores binary frames', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const handler = vi.fn()
      conn.on('message', handler)
      conn.on('chat', handler)
      socket.fireMessage(new TextEncoder().encode('{"event":"chat","data":1}').buffer)
      socket.fireMessage(undefined)
      expect(handler).not.toHaveBeenCalled()
    })

    it('ignores unknown events without registered handlers', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      expect(() => socket.fireFrame('nobody-listens', {})).not.toThrow()
      expect(conn.getState()).toBe('connected')
    })
  })

  describe('presence', () => {
    it("updates presence from 'molecule:presence' and notifies handlers", async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      void conn.joinRoom('room-1')
      const handler = vi.fn()
      conn.onPresenceChange(handler)
      const presence: PresenceInfo[] = [{ clientId: 'c1' }, { clientId: 'c2' }]
      socket.fireFrame('molecule:presence', { room: 'room-1', presence })
      expect(conn.getPresence('room-1')).toEqual(presence)
      expect(handler).toHaveBeenCalledWith(presence, 'room-1')
    })

    it('CONSUMER PROPERTY: a single handler joined to TWO rooms can tell which room each presence update is for', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      void conn.joinRoom('room-a')
      void conn.joinRoom('room-b')
      const byRoom = new Map<string, PresenceInfo[]>()
      conn.onPresenceChange((presence, roomId) => {
        byRoom.set(roomId, presence)
      })
      socket.fireFrame('molecule:presence', { room: 'room-a', presence: [{ clientId: 'a1' }] })
      socket.fireFrame('molecule:presence', {
        room: 'room-b',
        presence: [{ clientId: 'b1' }, { clientId: 'b2' }],
      })
      expect(byRoom.get('room-a')).toEqual([{ clientId: 'a1' }])
      expect(byRoom.get('room-b')).toEqual([{ clientId: 'b1' }, { clientId: 'b2' }])
      expect(conn.getPresence('room-a')).toEqual([{ clientId: 'a1' }])
      expect(conn.getPresence('room-b')).toHaveLength(2)
    })

    it('normalizes entries to PresenceInfo and drops unusable ones', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      void conn.joinRoom('room-1')
      socket.fireFrame('molecule:presence', {
        room: 'room-1',
        presence: [
          { clientId: 'c1', joinedAt: '2026-01-01T00:00:00.000Z' },
          { clientId: 'c2', metadata: { name: 'Ada' } },
          { clientId: 'c3', metadata: ['not', 'an', 'object'] },
          { clientId: 7 },
          'c5',
          null,
        ],
      })
      expect(conn.getPresence('room-1')).toEqual([
        { clientId: 'c1' },
        { clientId: 'c2', metadata: { name: 'Ada' } },
        { clientId: 'c3' },
      ])
    })

    it('reads a non-array presence value as an empty room', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      void conn.joinRoom('room-1')
      socket.fireFrame('molecule:presence', { room: 'room-1', presence: [{ clientId: 'c1' }] })
      socket.fireFrame('molecule:presence', { room: 'room-1', presence: 'nobody' })
      expect(conn.getPresence('room-1')).toEqual([])
    })

    it('ignores presence for a room this connection is not in', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const handler = vi.fn()
      conn.onPresenceChange(handler)
      void conn.joinRoom('room-1')
      socket.fireFrame('molecule:joined', { room: 'room-1' })
      await conn.leaveRoom('room-1')
      // A presence frame that was already on its way when the app left.
      socket.fireFrame('molecule:presence', { room: 'room-1', presence: [{ clientId: 'c1' }] })
      socket.fireFrame('molecule:presence', {
        room: 'never-joined',
        presence: [{ clientId: 'c1' }],
      })
      expect(handler).not.toHaveBeenCalled()
      expect(conn.getPresence('room-1')).toEqual([])
      expect(conn.getPresence('never-joined')).toEqual([])
    })

    it('getPresence returns an empty array for unknown rooms', async () => {
      const { conn } = await createConnection()
      expect(conn.getPresence('unknown')).toEqual([])
    })

    it('getPresence returns a copy', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      void conn.joinRoom('room-1')
      socket.fireFrame('molecule:presence', { room: 'room-1', presence: [{ clientId: 'c1' }] })
      const first = conn.getPresence('room-1')
      first.push({ clientId: 'intruder' })
      expect(conn.getPresence('room-1')).toEqual([{ clientId: 'c1' }])
    })

    it('onPresenceChange supports multiple handlers', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      void conn.joinRoom('room-1')
      const first = vi.fn()
      const second = vi.fn()
      conn.onPresenceChange(first)
      conn.onPresenceChange(second)
      socket.fireFrame('molecule:presence', { room: 'room-1', presence: [{ clientId: 'c1' }] })
      expect(first).toHaveBeenCalledTimes(1)
      expect(second).toHaveBeenCalledTimes(1)
    })

    it('keeps the last known presence through a drop until the server sends a new list', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      void conn.joinRoom('room-1')
      socket.fireFrame('molecule:presence', { room: 'room-1', presence: [{ clientId: 'c1' }] })
      socket.fireClose()
      expect(conn.getPresence('room-1')).toEqual([{ clientId: 'c1' }])
    })
  })

  describe('heartbeat', () => {
    it("sends a 'molecule:ping' frame every heartbeatInterval (25s) while connected", async () => {
      const { socket } = await createConnection()
      socket.fireOpen()
      vi.advanceTimersByTime(24_999)
      expect(socket.sent).toHaveLength(0)
      vi.advanceTimersByTime(1)
      expect(socket.sent).toEqual(['{"event":"molecule:ping"}'])
      vi.advanceTimersByTime(25_000)
      expect(socket.sent).toHaveLength(2)
    })

    it('honors a custom heartbeatInterval', async () => {
      const { socket } = await createConnection({ config: { heartbeatInterval: 1000 } })
      socket.fireOpen()
      vi.advanceTimersByTime(3000)
      expect(socket.sent).toHaveLength(3)
    })

    it('heartbeatInterval: 0 sends no pings', async () => {
      const { socket } = await createConnection({ config: { heartbeatInterval: 0 } })
      socket.fireOpen()
      vi.advanceTimersByTime(600_000)
      expect(socket.sent).toHaveLength(0)
    })

    it('never reconnects against a server that does not answer pings', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      vi.advanceTimersByTime(600_000)
      expect(conn.getState()).toBe('connected')
      expect(socket.closeCalls).toHaveLength(0)
      expect(FakeWebSocket.instances).toHaveLength(1)
      expect(socket.sent).toHaveLength(24)
    })

    it('reconnects when a server that answers pings goes silent', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      vi.advanceTimersByTime(25_000)
      socket.fireFrame('molecule:pong')

      // The next ping draws nothing back.
      vi.advanceTimersByTime(25_000)
      expect(socket.sent).toHaveLength(2)
      vi.advanceTimersByTime(9999)
      expect(conn.getState()).toBe('connected')
      vi.advanceTimersByTime(1)

      expect(socket.closeCalls).toEqual([{ code: undefined, reason: undefined }])
      expect(conn.getState()).toBe('reconnecting')
      vi.advanceTimersByTime(1000)
      expect(FakeWebSocket.instances).toHaveLength(2)
    })

    it('any frame from the server counts as the answer to a ping', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      vi.advanceTimersByTime(25_000)
      socket.fireFrame('molecule:pong')
      // From here every ping starts the 10s wait. Stay 5s behind the pings:
      // each round crosses one ping and delivers a frame 5s after it.
      vi.advanceTimersByTime(5000)
      for (let round = 0; round < 5; round += 1) {
        vi.advanceTimersByTime(25_000)
        socket.fireFrame('chat', { round })
      }
      expect(socket.sent).toHaveLength(6)
      expect(conn.getState()).toBe('connected')
      expect(socket.closeCalls).toHaveLength(0)
    })

    it('a binary frame also proves the connection is alive', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      vi.advanceTimersByTime(25_000)
      socket.fireFrame('molecule:pong')
      vi.advanceTimersByTime(25_000)
      socket.fireMessage(new ArrayBuffer(2))
      vi.advanceTimersByTime(10_000)
      expect(conn.getState()).toBe('connected')
    })

    it('honors a custom heartbeatTimeout', async () => {
      const { conn, socket } = await createConnection({
        config: { heartbeatInterval: 1000, heartbeatTimeout: 300 },
      })
      socket.fireOpen()
      vi.advanceTimersByTime(1000)
      socket.fireFrame('molecule:pong')
      vi.advanceTimersByTime(1000)
      vi.advanceTimersByTime(299)
      expect(conn.getState()).toBe('connected')
      vi.advanceTimersByTime(1)
      expect(conn.getState()).toBe('reconnecting')
    })

    it('heartbeatTimeout: 0 never treats silence as a dead connection', async () => {
      const { conn, socket } = await createConnection({ config: { heartbeatTimeout: 0 } })
      socket.fireOpen()
      vi.advanceTimersByTime(25_000)
      socket.fireFrame('molecule:pong')
      vi.advanceTimersByTime(600_000)
      expect(conn.getState()).toBe('connected')
      expect(socket.closeCalls).toHaveLength(0)
    })

    it('requires each new socket to show again that its server answers pings', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      vi.advanceTimersByTime(25_000)
      socket.fireFrame('molecule:pong')
      socket.fireClose()
      vi.advanceTimersByTime(1000)
      const second = lastSocket()
      second.fireOpen()
      // This server never answers: silence must not end the new socket.
      vi.advanceTimersByTime(600_000)
      expect(conn.getState()).toBe('connected')
      expect(second.closeCalls).toHaveLength(0)
    })

    it("answers a server 'molecule:ping' with 'molecule:pong', echoing its data", async () => {
      const { socket } = await createConnection()
      socket.fireOpen()
      socket.fireFrame('molecule:ping', { ts: 123 })
      expect(socket.frames()).toEqual([{ event: 'molecule:pong', data: { ts: 123 } }])
    })

    it('stops pinging when the socket drops and when the app disconnects', async () => {
      const dropped = await createConnection()
      dropped.socket.fireOpen()
      dropped.socket.fireClose()
      const reconnected = await createConnection()
      reconnected.socket.fireOpen()
      reconnected.conn.disconnect()
      vi.advanceTimersByTime(600_000)
      expect(dropped.socket.sent).toHaveLength(0)
      expect(reconnected.socket.sent).toHaveLength(0)
    })

    it('sends no ping on a socket that is no longer open', async () => {
      const { socket } = await createConnection()
      socket.fireOpen()
      // The runtime has begun closing, but its 'close' event has not arrived.
      socket.readyState = 2
      vi.advanceTimersByTime(25_000)
      expect(socket.sent).toHaveLength(0)
    })
  })

  describe('reconnection', () => {
    it('re-joins all tracked rooms and fires onReconnect on reconnect', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const joinA = conn.joinRoom('room-a')
      const joinB = conn.joinRoom('room-b')
      socket.fireFrame('molecule:joined', { room: 'room-a' })
      socket.fireFrame('molecule:joined', { room: 'room-b' })
      await Promise.all([joinA, joinB])

      const onReconnect = vi.fn()
      conn.onReconnect(onReconnect)
      socket.fireClose()
      vi.advanceTimersToNextTimer()
      const second = lastSocket()
      second.fireOpen()

      expect(second.frames()).toEqual([
        { event: 'molecule:join', data: { room: 'room-a' } },
        { event: 'molecule:join', data: { room: 'room-b' } },
      ])
      expect(onReconnect).toHaveBeenCalledTimes(1)
      expect(conn.getState()).toBe('connected')
    })

    it('does not fire onReconnect on the first connect', async () => {
      const { conn, socket } = await createConnection()
      const onReconnect = vi.fn()
      conn.onReconnect(onReconnect)
      socket.fireOpen()
      expect(onReconnect).not.toHaveBeenCalled()
    })

    it('re-joins first and sends the outage queue only after the server confirms', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const join = conn.joinRoom('room-1')
      socket.fireFrame('molecule:joined', { room: 'room-1' })
      await join

      socket.fireClose()
      conn.sendTo('room-1', 'chat', { text: 'sent while offline' })
      vi.advanceTimersToNextTimer()
      const second = lastSocket()
      second.fireOpen()

      expect(second.frames()).toEqual([{ event: 'molecule:join', data: { room: 'room-1' } }])
      second.fireFrame('molecule:joined', { room: 'room-1' })
      expect(second.frames()).toEqual([
        { event: 'molecule:join', data: { room: 'room-1' } },
        { event: 'chat', data: { text: 'sent while offline' }, room: 'room-1' },
      ])
    })

    it("queues an event a 'connected' state handler sends behind the re-joins", async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      void conn.joinRoom('room-1')
      socket.fireFrame('molecule:joined', { room: 'room-1' })
      conn.onStateChange((state) => {
        if (state === 'connected') conn.sendTo('room-1', 'hello-again', {})
      })

      socket.fireClose()
      vi.advanceTimersToNextTimer()
      const second = lastSocket()
      second.fireOpen()
      expect(second.frames().map((frame) => frame.event)).toEqual(['molecule:join'])
      second.fireFrame('molecule:joined', { room: 'room-1' })
      expect(second.frames().map((frame) => frame.event)).toEqual(['molecule:join', 'hello-again'])
    })

    it('does not re-join a room the server denied', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const join = conn.joinRoom('private:1')
      socket.fireFrame('molecule:join-denied', { room: 'private:1', reason: 'denied' })
      await expect(join).rejects.toThrow('denied')
      socket.fireClose()
      vi.advanceTimersToNextTimer()
      lastSocket().fireOpen()
      expect(lastSocket().sent).toHaveLength(0)
    })

    it('a join still pending at the drop is re-sent and resolved on the new socket', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const join = conn.joinRoom('room-1')
      socket.fireClose()
      vi.advanceTimersToNextTimer()
      const second = lastSocket()
      second.fireOpen()
      expect(second.frames()).toEqual([{ event: 'molecule:join', data: { room: 'room-1' } }])
      second.fireFrame('molecule:joined', { room: 'room-1' })
      await expect(join).resolves.toBeUndefined()
    })

    it('a state handler that disconnects during the open stops everything after it', async () => {
      const { conn, socket } = await createConnection()
      conn.send('queued', {})
      conn.onStateChange((state) => {
        if (state === 'connected') conn.disconnect()
      })
      socket.fireOpen()
      expect(socket.sent).toHaveLength(0)
      expect(conn.getState()).toBe('disconnected')
      vi.advanceTimersByTime(600_000)
      expect(socket.sent).toHaveLength(0)
    })

    it('a state handler that disconnects on a drop cancels the reconnect', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      conn.onStateChange((state) => {
        if (state === 'reconnecting') conn.disconnect()
      })
      socket.fireClose()
      expect(conn.getState()).toBe('disconnected')
      vi.advanceTimersByTime(600_000)
      expect(FakeWebSocket.instances).toHaveLength(1)
    })
  })

  describe('disconnect', () => {
    it('closes the socket normally and cleans up all local state', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      void conn.joinRoom('room-1')
      socket.fireFrame('molecule:joined', { room: 'room-1' })
      socket.fireFrame('molecule:presence', { room: 'room-1', presence: [{ clientId: 'c1' }] })
      conn.on('chat', vi.fn())
      conn.onPresenceChange(vi.fn())
      conn.onReconnect(vi.fn())
      const stateHandler = vi.fn()
      conn.onStateChange(stateHandler)

      conn.disconnect()

      expect(socket.closeCalls).toEqual([{ code: 1000, reason: 'client disconnect' }])
      expect(socket.listenerCount('open')).toBe(0)
      expect(socket.listenerCount('message')).toBe(0)
      expect(socket.listenerCount('close')).toBe(0)
      expect(conn.getState()).toBe('disconnected')
      expect(conn.isConnected()).toBe(false)
      expect(stateHandler).toHaveBeenCalledWith('disconnected')
      expect(conn._getJoinedRooms().size).toBe(0)
      expect(conn.getPresence('room-1')).toEqual([])
      expect(conn._getEventHandlers().size).toBe(0)
      expect(conn._getPresenceChangeHandlers()).toHaveLength(0)
      expect(conn._getReconnectHandlers()).toHaveLength(0)
      expect(conn._getStateChangeHandlers()).toHaveLength(0)
      expect(conn._getBufferedEvents()).toHaveLength(0)
    })

    it("stays 'disconnected' after a manual disconnect even with autoReconnect on", async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      conn.disconnect()
      // The runtime's own close event for the socket arrives afterwards.
      socket.fireClose()
      vi.advanceTimersByTime(600_000)
      expect(conn.getState()).toBe('disconnected')
      expect(FakeWebSocket.instances).toHaveLength(1)
    })

    it('rejects still-pending joins', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      const join = conn.joinRoom('room-1')
      conn.disconnect()
      await expect(join).rejects.toThrow(
        'Connection disconnected before join for room "room-1" was confirmed',
      )
    })

    it('cancels a scheduled reconnect', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      socket.fireClose()
      expect(conn.getState()).toBe('reconnecting')
      conn.disconnect()
      vi.advanceTimersByTime(600_000)
      expect(FakeWebSocket.instances).toHaveLength(1)
      expect(conn.getState()).toBe('disconnected')
    })

    it('closes a socket that is still connecting and ignores it from then on', async () => {
      const { conn, socket } = await createConnection()
      conn.disconnect()
      expect(socket.closeCalls).toEqual([{ code: 1000, reason: 'client disconnect' }])
      socket.fireOpen()
      expect(conn.getState()).toBe('disconnected')
      expect(socket.sent).toHaveLength(0)
      vi.advanceTimersByTime(600_000)
      expect(FakeWebSocket.instances).toHaveLength(1)
    })

    it('drops events queued for delivery', async () => {
      const { conn, socket } = await createConnection()
      conn.send('queued', {})
      conn.disconnect()
      socket.fireOpen()
      expect(socket.sent).toHaveLength(0)
    })

    it('can be called twice', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      conn.disconnect()
      expect(() => conn.disconnect()).not.toThrow()
      expect(socket.closeCalls).toHaveLength(1)
    })

    it('survives a runtime that throws when closing', async () => {
      const { conn, socket } = await createConnection()
      socket.close = (): void => {
        throw new Error('InvalidStateError')
      }
      expect(() => conn.disconnect()).not.toThrow()
      expect(conn.getState()).toBe('disconnected')
    })
  })

  describe('internal methods', () => {
    it('_getUrl returns the connection URL', async () => {
      const { conn } = await createConnection({ url: 'wss://api.example.com/live' })
      expect(conn._getUrl()).toBe('wss://api.example.com/live')
    })

    it('_getOptions returns a connection options copy', async () => {
      const options: ConnectionOptions = { autoReconnect: false, maxRetries: 5 }
      const { conn } = await createConnection({ connectionOptions: options })
      const result = conn._getOptions()
      expect(result).toEqual(options)
      expect(result).not.toBe(options)
    })

    it('_getConfig returns a ws config copy', async () => {
      const config: WsConfig = { bufferEvents: false, maxBufferSize: 50, path: '/live' }
      const { conn } = await createConnection({ config })
      const result = conn._getConfig()
      expect(result).toEqual(config)
      expect(result).not.toBe(config)
    })

    it('_getJoinedRooms returns a copy of the tracked rooms', async () => {
      const { conn, socket } = await createConnection()
      socket.fireOpen()
      void conn.joinRoom('room-1')
      const rooms = conn._getJoinedRooms()
      expect(rooms.has('room-1')).toBe(true)
      rooms.add('fake')
      expect(conn._getJoinedRooms().has('fake')).toBe(false)
    })

    it('_triggerEvent routes through the incoming pipeline (reserved events filtered)', async () => {
      const { conn } = await createConnection()
      const appHandler = vi.fn()
      const reservedHandler = vi.fn()
      conn.on('custom', appHandler)
      conn.on('molecule:presence', reservedHandler)
      void conn.joinRoom('room-1')

      conn._triggerEvent('custom', { payload: true })
      conn._triggerEvent('molecule:presence', { room: 'room-1', presence: [{ clientId: 'c1' }] })

      expect(appHandler).toHaveBeenCalledWith({ payload: true })
      expect(reservedHandler).not.toHaveBeenCalled()
      expect(conn.getPresence('room-1')).toEqual([{ clientId: 'c1' }])
    })

    it('_triggerEvent with a ping while there is no open socket sends nothing', async () => {
      const { conn, socket } = await createConnection()
      expect(() => conn._triggerEvent('molecule:ping', {})).not.toThrow()
      expect(socket.sent).toHaveLength(0)
    })

    it('_setPresence sets presence and notifies handlers, tracked room or not', async () => {
      const { conn } = await createConnection()
      const handler = vi.fn()
      conn.onPresenceChange(handler)
      const presence: PresenceInfo[] = [{ clientId: 'c1', metadata: { name: 'Ada' } }]
      conn._setPresence('room-1', presence)
      expect(conn.getPresence('room-1')).toEqual(presence)
      expect(handler).toHaveBeenCalledWith(presence, 'room-1')
    })

    it('_setState overrides the reported state and notifies handlers', async () => {
      const { conn, socket } = await createConnection()
      const handler = vi.fn()
      conn.onStateChange(handler)
      conn._setState('reconnecting')
      expect(conn.getState()).toBe('reconnecting')
      expect(handler).toHaveBeenCalledWith('reconnecting')
      // Reporting 'connected' does not make a socket that is not open send.
      conn._setState('connected')
      conn.send('chat', {})
      expect(socket.sent).toHaveLength(0)
      expect(conn._getBufferedEvents()).toHaveLength(1)
    })

    it('_triggerReconnect sets connected state and fires reconnect handlers', async () => {
      const { conn } = await createConnection()
      const handler = vi.fn()
      conn.onReconnect(handler)
      conn._triggerReconnect()
      expect(conn.getState()).toBe('connected')
      expect(handler).toHaveBeenCalledTimes(1)
    })

    it('_flushBuffer drains the buffer without sending', async () => {
      const { conn, socket } = await createConnection()
      conn.send('e1', 'd1')
      conn.sendTo('room-1', 'e2', 'd2')
      const flushed = conn._flushBuffer()
      expect(flushed).toEqual([
        { event: 'e1', data: 'd1' },
        { event: 'e2', data: 'd2', roomId: 'room-1' },
      ])
      expect(conn._getBufferedEvents()).toHaveLength(0)
      socket.fireOpen()
      expect(socket.sent).toHaveLength(0)
    })

    it('_confirmJoin marks a room joined and resolves a pending join', async () => {
      const { conn } = await createConnection()
      const join = conn.joinRoom('room-1')
      conn._confirmJoin('room-1')
      await expect(join).resolves.toBeUndefined()
      conn._confirmJoin('room-2')
      expect(conn._getJoinedRooms()).toEqual(new Set(['room-1', 'room-2']))
    })

    it('_confirmLeave untracks a confirmed room and clears its presence', async () => {
      const { conn } = await createConnection()
      conn._confirmJoin('room-1')
      conn._setPresence('room-1', [{ clientId: 'c1' }])
      conn._confirmLeave('room-1')
      expect(conn._getJoinedRooms().has('room-1')).toBe(false)
      expect(conn.getPresence('room-1')).toEqual([])
    })

    it('_confirmLeave leaves a room alone while a join for it is still pending', async () => {
      const { conn } = await createConnection()
      void conn.joinRoom('room-1')
      conn._confirmLeave('room-1')
      expect(conn._getJoinedRooms().has('room-1')).toBe(true)
    })

    it('handler getters return copies', async () => {
      const { conn } = await createConnection()
      conn.on('chat', vi.fn())
      conn.onPresenceChange(vi.fn())
      conn.onReconnect(vi.fn())
      conn.onStateChange(vi.fn())

      expect(conn._getEventHandlers().get('chat')?.size).toBe(1)
      const presenceHandlers = conn._getPresenceChangeHandlers()
      presenceHandlers.push(vi.fn())
      expect(conn._getPresenceChangeHandlers()).toHaveLength(1)
      const reconnectHandlers = conn._getReconnectHandlers()
      reconnectHandlers.push(vi.fn())
      expect(conn._getReconnectHandlers()).toHaveLength(1)
      const stateHandlers = conn._getStateChangeHandlers()
      stateHandlers.push(vi.fn())
      expect(conn._getStateChangeHandlers()).toHaveLength(1)
    })

    it('re-sends molecule:join on reconnect and untracks room if re-authorization is denied', async () => {
      vi.useFakeTimers()
      try {
        const { conn, socket: firstSocket } = await createConnection({
          connectionOptions: {
            auth: { token: 'short-token' },
            reconnectDelay: 50,
            maxRetries: 3,
          },
          config: { jitter: 0, webSocketImpl: FakeWebSocket as unknown as WebSocketConstructor },
        })
        firstSocket.fireOpen()
        const joinPromise = conn.joinRoom('live:room-1')
        firstSocket.fireFrame('molecule:joined', { room: 'live:room-1' })
        await joinPromise
        expect(conn._getJoinedRooms().has('live:room-1')).toBe(true)

        // Connection drops -> reconnect opens a fresh socket and re-issues molecule:join
        firstSocket.fireClose()
        await vi.advanceTimersByTimeAsync(60)
        const secondSocket = lastSocket()
        expect(secondSocket).not.toBe(firstSocket)
        expect(secondSocket.url).toContain('token=short-token')

        secondSocket.fireOpen()
        expect(secondSocket.frames()).toContainEqual({
          event: 'molecule:join',
          data: { room: 'live:room-1' },
        })

        // Server revokes membership on reconnect -> room is dropped from rejoin set
        secondSocket.fireFrame('molecule:join-denied', {
          room: 'live:room-1',
          reason: 'membership revoked',
        })
        expect(conn._getJoinedRooms().has('live:room-1')).toBe(false)
        conn.disconnect()
      } finally {
        vi.useRealTimers()
      }
    })
  })
})
