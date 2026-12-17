/**
 * Browser WebSocket implementation of the molecule RealtimeClientProvider.
 *
 * `connect()` opens a standard `WebSocket` to the server
 * (`@molecule/api-realtime-ws` attaches the matching `ws` server to the API's
 * HTTP server). Rooms, presence, queuing, heartbeat and reconnect-rejoin are
 * all handled by the provider — framework bindings consume the standard
 * `RealtimeConnection` API and never touch the socket directly.
 *
 * Every frame is one JSON text message. Client → server frames are
 * `{ event, data, room? }`; server → client frames are `{ event, data }`.
 * Reserved protocol events (client → server: `molecule:join`,
 * `molecule:leave`, `molecule:ping`, `molecule:pong`; server → client:
 * `molecule:joined`, `molecule:left`, `molecule:join-denied`,
 * `molecule:presence`, `molecule:ping`, `molecule:pong`) are consumed
 * internally and NEVER dispatched to app-level `on()` handlers.
 *
 * @module
 */

import { snapshotCredentials } from '@molecule/app-logger'
import type {
  ConnectionOptions,
  ConnectionState,
  ConnectionStateHandler,
  PresenceChangeHandler,
  PresenceInfo,
  RealtimeClientProvider,
  RealtimeConnection,
  RealtimeEventHandler,
} from '@molecule/app-realtime'

import type {
  BufferedEvent,
  WebSocketConstructor,
  WebSocketEventLike,
  WebSocketLike,
  WsConfig,
  WsConnection,
} from './types.js'

/**
 * The endpoint path `connect('')` and `connect('/')` use when the provider
 * config sets no `path`. `@molecule/api-realtime-ws` accepts a WebSocket
 * upgrade on any path of the HTTP server it is attached to, so this is a
 * routing convention for dev proxies and production routers, not a path the
 * server has to be configured with.
 */
export const WS_DEFAULT_PATH = '/realtime'

// ---------------------------------------------------------------------------
// Reserved protocol events (pinned contract with @molecule/api-realtime-ws)
// ---------------------------------------------------------------------------

/** Client → server: request to join a room. Payload `{ room }`. */
const EVENT_JOIN = 'molecule:join'
/** Client → server: request to leave a room. Payload `{ room }`. */
const EVENT_LEAVE = 'molecule:leave'
/** Server → client: a join was confirmed. Payload `{ room }`. */
const EVENT_JOINED = 'molecule:joined'
/** Server → client: the client left a room. Payload `{ room }`. */
const EVENT_LEFT = 'molecule:left'
/** Server → client: a join was denied. Payload `{ room, reason? }`. */
const EVENT_JOIN_DENIED = 'molecule:join-denied'
/** Server → client: presence update for a room. Payload `{ room, presence }`. */
const EVENT_PRESENCE = 'molecule:presence'
/** Either direction: heartbeat probe, answered with `molecule:pong`. */
const EVENT_PING = 'molecule:ping'
/** Either direction: the answer to a `molecule:ping`. */
const EVENT_PONG = 'molecule:pong'
/** Prefix marking the reserved molecule protocol namespace. */
const RESERVED_PREFIX = 'molecule:'
/** The event name a frame without an `event` field carries (the server's own default). */
const DEFAULT_EVENT = 'message'

/** The standard `WebSocket.OPEN` ready state. */
const READY_STATE_OPEN = 1
/** The standard close code for a normal, intentional closure. */
const CLOSE_NORMAL = 1000

const DEFAULT_RECONNECT_DELAY = 1000
const DEFAULT_MAX_RETRIES = 10
const DEFAULT_MAX_RECONNECT_DELAY = 30_000
const DEFAULT_BACKOFF_FACTOR = 2
const DEFAULT_JITTER = 0.5
const DEFAULT_CONNECT_TIMEOUT = 20_000
const DEFAULT_HEARTBEAT_INTERVAL = 25_000
const DEFAULT_HEARTBEAT_TIMEOUT = 10_000
const DEFAULT_SEND_HOLD_TIMEOUT = 5000
const DEFAULT_MAX_BUFFER_SIZE = 100

/** Matches a URL that names its own scheme and host (`wss://…`, `https://…`). */
const ABSOLUTE_URL = /^[a-z][a-z\d+.-]*:\/\//i

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

/** A joinRoom() promise awaiting server confirmation ('molecule:joined' / 'molecule:join-denied'). */
interface PendingJoin {
  /** The promise returned to the joinRoom() caller. */
  promise: Promise<void>
  /** Resolves the promise (join confirmed). */
  resolve: () => void
  /** Rejects the promise (join denied / connection torn down). */
  reject: (error: Error) => void
}

/** A queued event with the frame it was serialized to when it was sent. */
interface QueuedFrame {
  /** The event as the app sent it (what `_getBufferedEvents()` reports). */
  buffered: BufferedEvent
  /** The JSON text frame to put on the wire. */
  frame: string
}

/** A parsed incoming `{ event, data }` frame. */
interface IncomingFrame {
  /** The event name. */
  event: string
  /** The event payload. */
  data: unknown
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Whether a value is a plain JSON object (not `null`, not an array).
 *
 * @param value - The value to test.
 * @returns `true` for a non-null, non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reads a duration or ratio option, falling back when it is missing or not a
 * finite, non-negative number.
 *
 * @param value - The configured value.
 * @param fallback - The default to use instead of an unusable value.
 * @returns The usable value.
 */
function numberOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

/**
 * Reads a count option that may be `Infinity` (retry forever), falling back
 * when it is missing, negative or `NaN`.
 *
 * @param value - The configured value.
 * @param fallback - The default to use instead of an unusable value.
 * @returns The usable count.
 */
function countOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && value >= 0 ? value : fallback
}

/**
 * Extracts the room name from an incoming protocol payload, or `undefined`
 * when the payload is malformed.
 *
 * @param data - The raw incoming payload.
 * @returns The room name, or `undefined` when absent/invalid.
 */
function roomOf(data: unknown): string | undefined {
  if (!isRecord(data)) return undefined
  return typeof data.room === 'string' ? data.room : undefined
}

/**
 * Normalizes the `presence` list of a `molecule:presence` frame to the core
 * `PresenceInfo` shape, dropping entries without a string `clientId`.
 *
 * @param value - The raw `presence` value from the frame.
 * @returns The presence list (empty when the value is not an array).
 */
function toPresenceList(value: unknown): PresenceInfo[] {
  if (!Array.isArray(value)) return []
  const entries: unknown[] = value
  const list: PresenceInfo[] = []
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.clientId !== 'string') continue
    const info: PresenceInfo = { clientId: entry.clientId }
    if (isRecord(entry.metadata)) info.metadata = entry.metadata
    list.push(info)
  }
  return list
}

/**
 * Serializes one outgoing frame in the server's `{ event, data, room? }`
 * envelope.
 *
 * @param event - The event name.
 * @param data - The event payload.
 * @param room - The target room, for a room-scoped event.
 * @returns The JSON text frame.
 * @throws {TypeError} When `data` cannot be serialized as JSON (a circular structure, a BigInt).
 */
function encodeFrame(event: string, data: unknown, room?: string): string {
  return JSON.stringify(room === undefined ? { event, data } : { event, data, room })
}

/**
 * Parses one incoming text frame, tolerating what the server tolerates: a
 * frame without an `event` field is a `'message'` event.
 *
 * @param raw - The frame's text.
 * @returns The parsed frame, or `undefined` when it is not a JSON object with a usable event name.
 */
function parseFrame(raw: string): IncomingFrame | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (_error) {
    // Intentional: a non-JSON frame is not part of this protocol; it is
    // dropped the same way the server drops one.
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const event = parsed.event === undefined ? DEFAULT_EVENT : parsed.event
  if (typeof event !== 'string' || event === '') return undefined
  return { event, data: parsed.data }
}

/**
 * Serializes `ConnectionOptions.auth` as URL query parameters — the only
 * place a browser WebSocket can carry handshake data, and where
 * `@molecule/api-realtime-ws` reads the `auth` it gives to join guards.
 * Strings are sent as they are, numbers/booleans/bigints as text, objects as
 * JSON; `null`, `undefined`, functions and symbols are skipped.
 *
 * @param auth - The auth payload from the connection options.
 * @returns The encoded `key=value&…` string (empty when there is nothing to send).
 */
function serializeAuth(auth: Record<string, unknown> | undefined): string {
  if (!auth) return ''
  const pairs: string[] = []
  for (const [key, value] of Object.entries(auth)) {
    let text: string | undefined
    if (typeof value === 'string') {
      text = value
    } else if (
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      typeof value === 'bigint'
    ) {
      text = String(value)
    } else if (typeof value === 'object' && value !== null) {
      text = JSON.stringify(value)
    }
    if (text === undefined) continue
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(text)}`)
  }
  return pairs.join('&')
}

/**
 * Reads the page's origin (`https://app.example.com`), when this runtime has
 * one.
 *
 * @returns The origin, or `undefined` outside a page served over a network scheme.
 */
function pageOrigin(): string | undefined {
  const location: unknown = Reflect.get(globalThis, 'location')
  if (typeof location !== 'object' || location === null) return undefined
  const protocol: unknown = Reflect.get(location, 'protocol')
  const host: unknown = Reflect.get(location, 'host')
  if (typeof protocol !== 'string' || typeof host !== 'string' || host === '') return undefined
  return `${protocol}//${host}`
}

/**
 * Removes the query string from an endpoint so it can appear in an error
 * message (the query carries the auth payload).
 *
 * @param endpoint - The resolved endpoint URL.
 * @returns The endpoint up to, and not including, its `?`.
 */
function withoutQuery(endpoint: string): string {
  const queryIndex = endpoint.indexOf('?')
  return queryIndex === -1 ? endpoint : endpoint.slice(0, queryIndex)
}

/**
 * Resolves the URL passed to `connect()` to the `ws://` / `wss://` endpoint
 * the socket opens, with the auth payload in its query string.
 *
 * `''` and `'/'` mean the configured `path` on the configured `baseUrl` (the
 * page's own origin by default); any other relative URL resolves against the
 * same base; an absolute URL is used as given. `http`/`https` become
 * `ws`/`wss`, and a `#fragment` is dropped (a WebSocket URL may not have one).
 *
 * @param url - The URL passed to `connect()`.
 * @param config - The provider configuration.
 * @param auth - The auth payload from the connection options.
 * @returns The endpoint URL.
 * @throws {Error} When a relative URL has no base to resolve against, or the URL is invalid or not an http(s)/ws(s) URL.
 */
function resolveEndpoint(
  url: string,
  config: WsConfig,
  auth: Record<string, unknown> | undefined,
): string {
  const target = url === '' || url === '/' ? (config.path ?? WS_DEFAULT_PATH) : url
  let base: string | undefined
  if (!ABSOLUTE_URL.test(target)) {
    base = config.baseUrl ?? pageOrigin()
    if (base === undefined) {
      throw new Error(
        snapshotCredentials(
          `@molecule/app-realtime-ws cannot resolve the relative URL "${target}": this runtime has no page origin. ` +
            'Pass an absolute ws:// or wss:// URL to connect(), or set `baseUrl` in createWsProvider().',
        ),
      )
    }
  }

  if (!URL.canParse(target, base)) {
    throw new Error(
      snapshotCredentials(
        `@molecule/app-realtime-ws cannot connect: "${target}"${base === undefined ? '' : ` on base "${base}"`} is not a valid URL.`,
      ),
    )
  }
  const href = new URL(target, base).href

  const hashIndex = href.indexOf('#')
  let endpoint = (hashIndex === -1 ? href : href.slice(0, hashIndex)).replace(/^http/i, 'ws')
  if (!/^wss?:\/\//i.test(endpoint)) {
    throw new Error(
      snapshotCredentials(
        `@molecule/app-realtime-ws cannot connect to "${withoutQuery(endpoint)}": only ws://, wss://, http:// and https:// URLs are supported.`,
      ),
    )
  }

  const query = serializeAuth(auth)
  if (query !== '') {
    const separator = !endpoint.includes('?') ? '?' : /[?&]$/.test(endpoint) ? '' : '&'
    endpoint = `${endpoint}${separator}${query}`
  }
  return endpoint
}

/**
 * Finds the WebSocket constructor to use: the configured one, else the
 * runtime's global `WebSocket`. Looked up per connection, never at import
 * time, so importing this bond is safe where no WebSocket exists.
 *
 * @param config - The provider configuration.
 * @returns The constructor.
 * @throws {Error} When the runtime has no global `WebSocket` and none was configured.
 */
function resolveWebSocketConstructor(config: WsConfig): WebSocketConstructor {
  if (config.webSocketImpl) return config.webSocketImpl
  const candidate: unknown = Reflect.get(globalThis, 'WebSocket')
  if (typeof candidate !== 'function') {
    throw new Error(
      '@molecule/app-realtime-ws needs a WebSocket implementation: this runtime has no global `WebSocket`. ' +
        'Pass one as `webSocketImpl` in createWsProvider().',
    )
  }
  return candidate as WebSocketConstructor
}

/**
 * Closes a socket this connection no longer listens to, ignoring a runtime
 * that objects to closing a socket in its current state.
 *
 * @param socket - The socket to close.
 * @param code - The close code, when the closure is intentional.
 * @param reason - The close reason, when the closure is intentional.
 */
function closeQuietly(socket: WebSocketLike, code?: number, reason?: string): void {
  try {
    if (code === undefined) socket.close()
    else socket.close(code, reason)
  } catch (_error) {
    // Intentional: the socket is being discarded either way; a refusal to
    // close one that never opened or is already closed changes nothing.
  }
}

// ---------------------------------------------------------------------------
// Connection instance
// ---------------------------------------------------------------------------

/**
 * Creates a WsConnection backed by a standard WebSocket and starts
 * connecting.
 *
 * @param url - The server URL. `''` or `'/'` connects to the configured path
 *   on the configured base (same-origin by default); a relative URL resolves
 *   against that base; an absolute URL connects directly to it.
 * @param connectionOptions - Connection configuration from the core interface.
 * @param config - WebSocket-specific configuration.
 * @returns A WsConnection in the `'connecting'` state.
 * @throws {Error} When no WebSocket implementation exists, or the URL cannot be resolved or opened.
 */
function createConnectionInstance(
  url: string,
  connectionOptions: ConnectionOptions,
  config: WsConfig,
): WsConnection {
  const webSocketConstructor = resolveWebSocketConstructor(config)

  const autoReconnect = connectionOptions.autoReconnect ?? true
  const reconnectDelay = numberOr(connectionOptions.reconnectDelay, DEFAULT_RECONNECT_DELAY)
  const maxRetries = countOr(connectionOptions.maxRetries, DEFAULT_MAX_RETRIES)
  // An explicit base delay above the cap is still honored as the delay.
  const maxReconnectDelay = Math.max(
    reconnectDelay,
    numberOr(config.maxReconnectDelay, DEFAULT_MAX_RECONNECT_DELAY),
  )
  const backoffFactor = Math.max(1, numberOr(config.backoffFactor, DEFAULT_BACKOFF_FACTOR))
  const jitter = Math.min(1, numberOr(config.jitter, DEFAULT_JITTER))
  const connectTimeout = numberOr(config.connectTimeout, DEFAULT_CONNECT_TIMEOUT)
  const heartbeatInterval = numberOr(config.heartbeatInterval, DEFAULT_HEARTBEAT_INTERVAL)
  const heartbeatTimeout = numberOr(config.heartbeatTimeout, DEFAULT_HEARTBEAT_TIMEOUT)
  const sendHoldTimeout = numberOr(config.sendHoldTimeout, DEFAULT_SEND_HOLD_TIMEOUT)
  const bufferEnabled = config.bufferEvents ?? true
  const maxBufferSize = numberOr(config.maxBufferSize, DEFAULT_MAX_BUFFER_SIZE)

  let state: ConnectionState = 'connecting'
  let hasConnectedOnce = false
  /** Terminal: `disconnect()` was called, or every reconnect attempt failed. */
  let closed = false
  /** Failed attempts since the socket was last open. */
  let retryCount = 0

  /** The socket this connection currently listens to. */
  let socket: WebSocketLike | undefined
  /** Removes this connection's listeners from {@link socket}. */
  let detachSocket: (() => void) | undefined
  /** Whether the server has answered a ping on the current socket. */
  let pongSeen = false

  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let connectTimer: ReturnType<typeof setTimeout> | undefined
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined
  let pongTimer: ReturnType<typeof setTimeout> | undefined

  /** Rooms the app wants to be in — re-joined on every (re)connect. */
  const desiredRooms = new Set<string>()
  /** Rooms the server has confirmed via 'molecule:joined'. Cleared on disconnect. */
  const confirmedRooms = new Set<string>()
  const pendingJoins = new Map<string, PendingJoin>()
  /**
   * Rooms whose join is on the wire and still inside its hold window, each
   * with the timer that ends the window. The queue is held while this is
   * non-empty: the server drops an event for a room until the join is done.
   */
  const joinHolds = new Map<string, ReturnType<typeof setTimeout>>()
  /**
   * Rooms the app left while their join was still on the wire. If the server
   * confirms such a join after all, the room is left again.
   */
  const cancelledJoins = new Set<string>()
  const eventHandlers = new Map<string, Set<RealtimeEventHandler>>()
  const presenceMap = new Map<string, PresenceInfo[]>()
  const presenceChangeHandlers: PresenceChangeHandler[] = []
  const reconnectHandlers: Array<() => void> = []
  const stateChangeHandlers: ConnectionStateHandler[] = []
  let queue: QueuedFrame[] = []

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /**
   * Updates the connection state and notifies state change handlers.
   *
   * @param newState - The new connection state.
   */
  function setState(newState: ConnectionState): void {
    if (newState === state) return
    state = newState
    for (const handler of [...stateChangeHandlers]) {
      handler(newState)
    }
  }

  /**
   * Returns the current socket when it can carry a frame right now.
   *
   * @returns The open socket, or `undefined` while there is none.
   */
  function liveSocket(): WebSocketLike | undefined {
    return socket !== undefined && socket.readyState === READY_STATE_OPEN ? socket : undefined
  }

  /**
   * Sends a reserved protocol frame when the socket is open; protocol frames
   * are never queued (joins are re-sent on reconnect, the rest is moot).
   *
   * @param event - The reserved event name.
   * @param data - The frame's payload.
   */
  function sendProtocolFrame(event: string, data?: unknown): void {
    liveSocket()?.send(encodeFrame(event, data))
  }

  /**
   * Sends every queued event, in original order, once the socket is open and
   * no room join is being waited for.
   */
  function flushQueue(): void {
    const live = liveSocket()
    if (!live || joinHolds.size > 0) return
    const frames = queue
    queue = []
    for (const queued of frames) {
      live.send(queued.frame)
    }
  }

  /**
   * Ends the hold a room's pending join places on the queue, and sends the
   * queue if that was the last one.
   *
   * @param room - The room name.
   */
  function releaseJoinHold(room: string): void {
    const timer = joinHolds.get(room)
    if (timer === undefined) return
    clearTimeout(timer)
    joinHolds.delete(room)
    flushQueue()
  }

  /**
   * Sends a 'molecule:join' request for a room and holds the queue until the
   * server answers it (or `sendHoldTimeout` passes).
   *
   * @param room - The room name.
   */
  function sendJoin(room: string): void {
    sendProtocolFrame(EVENT_JOIN, { room })
    if (!bufferEnabled || sendHoldTimeout === 0) return
    const previous = joinHolds.get(room)
    if (previous !== undefined) clearTimeout(previous)
    joinHolds.set(
      room,
      setTimeout(() => {
        joinHolds.delete(room)
        flushQueue()
      }, sendHoldTimeout),
    )
  }

  /**
   * Sends an app event now when the socket is open and nothing is ahead of
   * it; otherwise queues it (config.bufferEvents, up to config.maxBufferSize)
   * or drops it. Serialized up front, so an unserializable payload throws at
   * the call that sent it, whatever the connection state.
   *
   * @param buffered - The event to send.
   */
  function sendEvent(buffered: BufferedEvent): void {
    const frame = encodeFrame(buffered.event, buffered.data, buffered.roomId)
    const live = liveSocket()
    if (live && (!bufferEnabled || (joinHolds.size === 0 && queue.length === 0))) {
      live.send(frame)
      return
    }
    if (closed || !bufferEnabled) return
    if (queue.length < maxBufferSize) {
      queue.push({ buffered, frame })
    }
  }

  /**
   * Rejects every pending joinRoom() promise.
   *
   * @param describe - Builds the rejection message for a room.
   */
  function rejectPendingJoins(describe: (room: string) => string): void {
    for (const [room, pending] of pendingJoins) {
      pending.reject(new Error(describe(room)))
    }
    pendingJoins.clear()
  }

  /**
   * Marks a room as joined (server-confirmed) and resolves any pending
   * joinRoom() promise for it. A confirmation for a join the app has since
   * cancelled with leaveRoom() leaves the room again instead.
   *
   * @param room - The room name.
   */
  function handleJoined(room: string): void {
    if (cancelledJoins.delete(room) && !desiredRooms.has(room)) {
      // The join outran the leave on the server: the server now lists this
      // client as a member of a room the app left. Leave it for real.
      sendProtocolFrame(EVENT_LEAVE, { room })
      return
    }
    desiredRooms.add(room)
    confirmedRooms.add(room)
    const pending = pendingJoins.get(room)
    if (pending) {
      pendingJoins.delete(room)
      pending.resolve()
    }
    releaseJoinHold(room)
  }

  /**
   * Marks a room as left and clears its local presence, so it is not
   * re-joined on reconnect. Ignored while a join for the room is waiting for
   * its answer: the server only sends 'molecule:left' to acknowledge a
   * leaveRoom(), so that frame belongs to a leave the app has since reversed.
   *
   * @param room - The room name.
   */
  function handleLeft(room: string): void {
    if (desiredRooms.has(room) && !confirmedRooms.has(room)) return
    desiredRooms.delete(room)
    confirmedRooms.delete(room)
    presenceMap.delete(room)
  }

  /**
   * Rejects any pending joinRoom() promise for a denied room and untracks
   * it (a denied join would be denied again on reconnect, so it is not
   * re-attempted automatically).
   *
   * @param room - The room name.
   * @param reason - The server-provided denial reason, if any.
   */
  function handleJoinDenied(room: string, reason: string | undefined): void {
    desiredRooms.delete(room)
    confirmedRooms.delete(room)
    cancelledJoins.delete(room)
    const pending = pendingJoins.get(room)
    if (pending) {
      pendingJoins.delete(room)
      pending.reject(new Error(snapshotCredentials(reason ?? `Join denied for room "${room}"`)))
    }
    releaseJoinHold(room)
  }

  /**
   * Updates the presence list for a room and notifies presence change
   * handlers.
   *
   * @param room - The room whose presence changed.
   * @param presence - The updated presence list.
   */
  function handlePresence(room: string, presence: PresenceInfo[]): void {
    presenceMap.set(room, [...presence])
    for (const handler of [...presenceChangeHandlers]) {
      // Pass `room` so a consumer joined to multiple rooms can tell which
      // room's member list this update replaces.
      handler([...presence], room)
    }
  }

  /**
   * Routes an incoming server event: reserved 'molecule:*' protocol events
   * are consumed internally (join/leave confirmations, denials, presence,
   * heartbeat); unknown reserved events are ignored; everything else is
   * dispatched to handlers registered via on(). Reserved events never reach
   * app handlers.
   *
   * @param event - The incoming event name.
   * @param data - The event payload.
   */
  function handleIncoming(event: string, data: unknown): void {
    if (event === EVENT_PRESENCE) {
      const room = roomOf(data)
      // A presence frame can still be on its way when the app leaves the
      // room; one for a room this connection is not in is stale.
      if (room !== undefined && desiredRooms.has(room) && isRecord(data)) {
        handlePresence(room, toPresenceList(data.presence))
      }
      return
    }
    if (event === EVENT_JOINED) {
      const room = roomOf(data)
      if (room !== undefined) handleJoined(room)
      return
    }
    if (event === EVENT_LEFT) {
      const room = roomOf(data)
      if (room !== undefined) handleLeft(room)
      return
    }
    if (event === EVENT_JOIN_DENIED) {
      const room = roomOf(data)
      if (room !== undefined && isRecord(data)) {
        handleJoinDenied(room, typeof data.reason === 'string' ? data.reason : undefined)
      }
      return
    }
    if (event === EVENT_PONG) {
      // The server answers pings: from here on a ping that draws no frame
      // back means the connection is dead (see startHeartbeat).
      pongSeen = true
      return
    }
    if (event === EVENT_PING) {
      sendProtocolFrame(EVENT_PONG, data)
      return
    }
    if (event.startsWith(RESERVED_PREFIX)) {
      // Unknown reserved-namespace event (protocol evolution) — never leak
      // it to app-level handlers.
      return
    }
    const handlers = eventHandlers.get(event)
    if (handlers) {
      for (const handler of [...handlers]) {
        handler(data)
      }
    }
  }

  // -------------------------------------------------------------------------
  // Socket lifecycle
  // -------------------------------------------------------------------------

  /**
   * Stops listening to the current socket and clears everything that only
   * meant something while it was open: its timers, the server's room
   * confirmations and the holds on the queue.
   *
   * @returns The socket that was current, for the caller to close.
   */
  function releaseSocket(): WebSocketLike | undefined {
    const released = socket
    socket = undefined
    detachSocket?.()
    detachSocket = undefined
    if (connectTimer !== undefined) clearTimeout(connectTimer)
    if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer)
    if (pongTimer !== undefined) clearTimeout(pongTimer)
    connectTimer = undefined
    heartbeatTimer = undefined
    pongTimer = undefined
    for (const timer of joinHolds.values()) clearTimeout(timer)
    joinHolds.clear()
    cancelledJoins.clear()
    // Server-side membership is gone; desiredRooms is kept for re-join.
    confirmedRooms.clear()
    return released
  }

  /**
   * Ends the connection for good after the last reconnect attempt failed
   * (or a drop with autoReconnect off): nothing will open another socket, so
   * joins still waiting are rejected and the queue is dropped.
   */
  function giveUp(): void {
    closed = true
    setState('disconnected')
    rejectPendingJoins(
      (room) => `Connection closed before the join for room "${room}" was confirmed`,
    )
    queue = []
  }

  /**
   * Computes the delay before the next reconnect attempt: the base delay
   * grown by the backoff factor per failed attempt, capped, then shortened
   * by a random share (jitter).
   *
   * @returns The delay in milliseconds.
   */
  function nextReconnectDelay(): number {
    const exponential =
      reconnectDelay === 0 ? 0 : reconnectDelay * backoffFactor ** (retryCount - 1)
    const capped = Math.min(maxReconnectDelay, exponential)
    return Math.round(capped * (1 - jitter * Math.random()))
  }

  /**
   * Reacts to the socket being gone (it closed, never opened, or stopped
   * answering): schedules the next attempt, or gives up when reconnecting is
   * off or exhausted. Does nothing after `disconnect()`.
   */
  function handleConnectionLost(): void {
    if (closed) return
    if (!autoReconnect || retryCount >= maxRetries) {
      giveUp()
      return
    }
    retryCount += 1
    // A connection that has never been open is still connecting, as far as
    // the app's UI is concerned; only a drop is a "reconnect".
    setState(hasConnectedOnce ? 'reconnecting' : 'connecting')
    if (closed) return
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      try {
        openSocket()
      } catch (_error) {
        // Intentional: the URL or auth payload stopped resolving between
        // attempts (connect() already surfaced any error present from the
        // start). The attempt counts as failed.
        handleConnectionLost()
      }
    }, nextReconnectDelay())
  }

  /**
   * Discards a socket that is not doing its job (it never opened, or the
   * server stopped answering) and moves on to the next attempt.
   */
  function abandonSocket(): void {
    const dead = releaseSocket()
    if (dead) closeQuietly(dead)
    handleConnectionLost()
  }

  /**
   * Starts the heartbeat on a freshly opened socket: a 'molecule:ping' every
   * `heartbeatInterval`. Once the server has shown it answers pings, a ping
   * that draws no frame back within `heartbeatTimeout` ends the socket.
   */
  function startHeartbeat(): void {
    if (heartbeatInterval === 0) return
    heartbeatTimer = setInterval(() => {
      if (!liveSocket()) return
      sendProtocolFrame(EVENT_PING)
      if (!pongSeen || heartbeatTimeout === 0 || pongTimer !== undefined) return
      pongTimer = setTimeout(() => {
        pongTimer = undefined
        abandonSocket()
      }, heartbeatTimeout)
    }, heartbeatInterval)
  }

  /**
   * Opens a socket to the endpoint and makes it the current one. The endpoint
   * is resolved on every attempt, so an auth payload updated in place is the
   * one the next reconnect sends.
   *
   * @throws {Error} When the URL cannot be resolved, or the runtime refuses to open it.
   */
  function openSocket(): void {
    const endpoint = resolveEndpoint(url, config, connectionOptions.auth)
    let next: WebSocketLike | undefined
    let openErrorKind: string | undefined
    try {
      next =
        config.protocols === undefined
          ? new webSocketConstructor(endpoint)
          : new webSocketConstructor(endpoint, config.protocols)
    } catch (error) {
      // The runtime's message quotes the full URL, auth query included —
      // capture only its non-sensitive error name, then throw outside catch so
      // no credential-bearing runtime error object is attached as cause.
      openErrorKind = error instanceof Error ? error.name : typeof error
    }
    if (!next) {
      throw new Error(
        snapshotCredentials(
          `@molecule/app-realtime-ws could not open a WebSocket to "${withoutQuery(endpoint)}" (${openErrorKind ?? 'Error'}).`,
        ),
      )
    }

    const onOpen = (): void => {
      if (socket !== next) return
      if (connectTimer !== undefined) clearTimeout(connectTimer)
      connectTimer = undefined
      retryCount = 0
      const isReconnect = hasConnectedOnce
      hasConnectedOnce = true
      // Server room membership does not survive a disconnect — (re-)request
      // every desired room BEFORE announcing 'connected', so an event a state
      // handler sends is queued behind the joins it depends on.
      for (const room of desiredRooms) {
        sendJoin(room)
      }
      setState('connected')
      if (socket !== next) return
      flushQueue()
      startHeartbeat()
      if (isReconnect) {
        for (const handler of [...reconnectHandlers]) {
          handler()
        }
      }
    }

    const onMessage = (event: WebSocketEventLike): void => {
      if (socket !== next) return
      // Any frame proves the connection is alive.
      if (pongTimer !== undefined) clearTimeout(pongTimer)
      pongTimer = undefined
      // The protocol is JSON text frames only; a binary frame carries nothing.
      if (typeof event.data !== 'string') return
      const frame = parseFrame(event.data)
      if (frame) handleIncoming(frame.event, frame.data)
    }

    const onClose = (): void => {
      if (socket !== next) return
      releaseSocket()
      handleConnectionLost()
    }

    const onError = (): void => {
      // Intentional noop: a WebSocket 'error' event carries no detail, and
      // the 'close' event that always follows it drives the state machine.
      // The listener stays attached for the socket's whole life because an
      // EventEmitter-based implementation (the `ws` package) throws when an
      // 'error' is emitted with no listener.
    }

    next.addEventListener('open', onOpen)
    next.addEventListener('message', onMessage)
    next.addEventListener('close', onClose)
    next.addEventListener('error', onError)

    socket = next
    pongSeen = false
    detachSocket = (): void => {
      next.removeEventListener('open', onOpen)
      next.removeEventListener('message', onMessage)
      next.removeEventListener('close', onClose)
    }
    if (connectTimeout > 0) {
      connectTimer = setTimeout(() => {
        connectTimer = undefined
        abandonSocket()
      }, connectTimeout)
    }
  }

  // -------------------------------------------------------------------------
  // Instance
  // -------------------------------------------------------------------------

  const connection: WsConnection = {
    // -- Rooms ---------------------------------------------------------------

    /**
     * Joins a room. Resolves when the server confirms with 'molecule:joined';
     * rejects with the server's reason on 'molecule:join-denied'. While
     * disconnected the join is deferred — the promise stays pending and the
     * request is sent on (re)connect. Rejects at once on a connection that is
     * closed for good.
     */
    joinRoom(roomId: string): Promise<void> {
      if (closed) {
        // Nothing will ever send this join: fail now instead of never.
        const refused = Promise.reject<void>(
          new Error(
            `Cannot join room "${roomId}": the connection is closed. Open a new one with connect().`,
          ),
        )
        refused.catch((_error) => {
          /* intentionally ignored — marks the rejection handled for a
             fire-and-forget caller; an awaiting caller still receives it */
        })
        return refused
      }
      cancelledJoins.delete(roomId)
      desiredRooms.add(roomId)
      if (confirmedRooms.has(roomId)) return Promise.resolve()
      const existing = pendingJoins.get(roomId)
      if (existing) return existing.promise
      let resolve!: () => void
      let reject!: (error: Error) => void
      const promise = new Promise<void>((res, rej) => {
        resolve = res
        reject = rej
      })
      // Attach a no-op rejection branch so a fire-and-forget joinRoom() whose
      // join is later denied (or torn down by disconnect()) does not surface
      // as an unhandled promise rejection. Callers that await the returned
      // promise still receive the rejection — this side branch only marks it
      // as handled when nobody is listening.
      promise.catch((_error) => {
        /* intentionally ignored — see comment above */
      })
      pendingJoins.set(roomId, { promise, resolve, reject })
      if (liveSocket()) {
        sendJoin(roomId)
      }
      return promise
    },

    /**
     * Leaves a room: untracks it locally, clears its presence, sends
     * 'molecule:leave' when connected, and resolves immediately (server
     * confirmation via 'molecule:left' is not awaited). A join still pending
     * for the room is rejected as cancelled.
     */
    leaveRoom(roomId: string): Promise<void> {
      const pending = pendingJoins.get(roomId)
      if (pending) {
        pendingJoins.delete(roomId)
        pending.reject(new Error(`Join for room "${roomId}" was cancelled by leaveRoom()`))
      }
      const joinOnTheWire = desiredRooms.has(roomId) && !confirmedRooms.has(roomId)
      desiredRooms.delete(roomId)
      confirmedRooms.delete(roomId)
      presenceMap.delete(roomId)
      if (liveSocket()) {
        // The server may still confirm a join it is evaluating right now.
        if (joinOnTheWire) cancelledJoins.add(roomId)
        sendProtocolFrame(EVENT_LEAVE, { room: roomId })
      }
      releaseJoinHold(roomId)
      return Promise.resolve()
    },

    // -- Messaging -----------------------------------------------------------

    /**
     * Sends `{ event, data }` to the server, which hands it to its message
     * handlers once per room this client is in. Sent at once when the socket
     * is open and no join is being waited for; otherwise queued
     * (config.bufferEvents, default true) up to config.maxBufferSize
     * (default 100). Events beyond the cap — or any undeliverable event while
     * queuing is disabled — are dropped.
     */
    send(event: string, data: unknown): void {
      sendEvent({ event, data })
    },

    /**
     * Sends `{ event, data, room }` to the server, which only accepts it if
     * this client is in that room. Queued while it cannot be delivered, same
     * policy as send().
     */
    sendTo(roomId: string, event: string, data: unknown): void {
      sendEvent({ event, data, roomId })
    },

    // -- Event listening -----------------------------------------------------

    on(event: string, handler: RealtimeEventHandler): void {
      let handlers = eventHandlers.get(event)
      if (!handlers) {
        handlers = new Set()
        eventHandlers.set(event, handlers)
      }
      handlers.add(handler)
    },

    off(event: string, handler?: RealtimeEventHandler): void {
      if (!handler) {
        eventHandlers.delete(event)
        return
      }
      const handlers = eventHandlers.get(event)
      if (handlers) {
        handlers.delete(handler)
        if (handlers.size === 0) {
          eventHandlers.delete(event)
        }
      }
    },

    // -- Presence ------------------------------------------------------------

    getPresence(roomId: string): PresenceInfo[] {
      return [...(presenceMap.get(roomId) ?? [])]
    },

    onPresenceChange(handler: PresenceChangeHandler): void {
      presenceChangeHandlers.push(handler)
    },

    // -- Connection lifecycle ------------------------------------------------

    /**
     * Closes the socket with a normal closure and performs full local
     * cleanup: timers are cancelled, pending joins are rejected, and all
     * rooms, presence, handlers, and queued events are cleared. Terminal —
     * create a new connection via the provider to reconnect.
     */
    disconnect(): void {
      closed = true
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer)
      reconnectTimer = undefined
      const released = releaseSocket()
      if (released) closeQuietly(released, CLOSE_NORMAL, 'client disconnect')
      setState('disconnected')
      rejectPendingJoins(
        (room) => `Connection disconnected before join for room "${room}" was confirmed`,
      )
      desiredRooms.clear()
      presenceMap.clear()
      eventHandlers.clear()
      presenceChangeHandlers.length = 0
      reconnectHandlers.length = 0
      stateChangeHandlers.length = 0
      queue = []
    },

    isConnected(): boolean {
      return state === 'connected'
    },

    getState(): ConnectionState {
      return state
    },

    onReconnect(handler: () => void): void {
      reconnectHandlers.push(handler)
    },

    onStateChange(handler: ConnectionStateHandler): void {
      stateChangeHandlers.push(handler)
    },

    // -- Internal methods (introspection / simulation hooks) ------------------

    _getUrl(): string {
      return url
    },

    _getOptions(): ConnectionOptions {
      return { ...connectionOptions }
    },

    _getConfig(): WsConfig {
      return { ...config }
    },

    _getJoinedRooms(): Set<string> {
      // Tracked (desired) rooms — the set re-joined on reconnect. Server
      // confirmations are tracked separately via the pending join promises.
      return new Set(desiredRooms)
    },

    _getBufferedEvents(): BufferedEvent[] {
      return queue.map((queued) => queued.buffered)
    },

    _triggerEvent(event: string, data: unknown): void {
      // Routed through the same pipeline as a real incoming frame — reserved
      // 'molecule:*' events are consumed by the protocol handlers and never
      // reach app-level handlers.
      handleIncoming(event, data)
    },

    _setPresence(roomId: string, presence: PresenceInfo[]): void {
      handlePresence(roomId, presence)
    },

    _setState(newState: ConnectionState): void {
      // Overrides the reported state only — the underlying socket is not
      // touched. Useful for tests and bindings simulating transitions.
      setState(newState)
    },

    _triggerReconnect(): void {
      // Simulates the reconnect notification only (state + handlers). The
      // real reconnect path (the socket opening again after a drop)
      // additionally re-joins desired rooms and sends the queue.
      setState('connected')
      for (const handler of [...reconnectHandlers]) {
        handler()
      }
    },

    _flushBuffer(): BufferedEvent[] {
      // Empties the queue WITHOUT sending — the provider itself sends it
      // over the socket, so this is only for callers that want to take over
      // delivery (or inspect-and-clear in tests).
      const flushed = queue.map((queued) => queued.buffered)
      queue = []
      return flushed
    },

    _confirmJoin(roomId: string): void {
      handleJoined(roomId)
    },

    _confirmLeave(roomId: string): void {
      handleLeft(roomId)
    },

    _getEventHandlers(): Map<string, Set<RealtimeEventHandler>> {
      return new Map(eventHandlers)
    },

    _getPresenceChangeHandlers(): PresenceChangeHandler[] {
      return [...presenceChangeHandlers]
    },

    _getReconnectHandlers(): Array<() => void> {
      return [...reconnectHandlers]
    },

    _getStateChangeHandlers(): ConnectionStateHandler[] {
      return [...stateChangeHandlers]
    },
  }

  openSocket()
  return connection
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

/**
 * Creates a realtime client provider backed by the standard `WebSocket`.
 *
 * `connect()` resolves immediately with the connection object in the
 * `'connecting'` state — the UI is never blocked on server availability; use
 * `onStateChange()` to observe the transition to `'connected'`. It rejects
 * only for what no retry can fix: no WebSocket implementation in this
 * runtime, or a URL that cannot be resolved or opened.
 *
 * @param config - Optional WebSocket-specific configuration.
 * @returns A `RealtimeClientProvider` backed by a WebSocket transport.
 *
 * @example
 * ```typescript
 * import { createWsProvider } from '@molecule/app-realtime-ws'
 * import { setProvider } from '@molecule/app-realtime'
 *
 * setProvider(createWsProvider({ baseUrl: 'https://api.example.com' }))
 * ```
 */
export function createWsProvider(config: WsConfig = {}): RealtimeClientProvider {
  return {
    connect(url: string, options: ConnectionOptions = {}): Promise<RealtimeConnection> {
      try {
        return Promise.resolve(createConnectionInstance(url, options, config))
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
    },
  }
}

/** Default WebSocket realtime client provider instance. */
export const provider: RealtimeClientProvider = createWsProvider()
