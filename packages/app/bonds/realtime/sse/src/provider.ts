/**
 * Server-Sent Events implementation of the molecule RealtimeClientProvider.
 *
 * `connect()` opens a real `EventSource` stream to the endpoint
 * `@molecule/api-realtime-sse` serves (`GET {path}`), and carries
 * client-to-server messages as `fetch` POSTs to the same endpoint
 * (`POST {path}` with `{ clientId, event, data }`). Rooms, presence, event
 * buffering, and reconnect-rejoin are all handled by the provider —
 * framework bindings consume the standard `RealtimeConnection` API and never
 * touch the stream directly.
 *
 * The first event of every stream is `connected` `{ clientId }`: the
 * connection is `'connected'` from that moment, because every POST must name
 * that client id. A dropped stream is closed and reopened by the provider
 * itself (exponential backoff with jitter) rather than by the browser, so the
 * new client id, the room re-joins and the `?lastEventId=` resume position
 * are all under its control.
 *
 * Reserved protocol events (client → server: `molecule:join`,
 * `molecule:leave`, `molecule:room-send`; server → client: `connected`,
 * `molecule:joined`, `molecule:left`, `molecule:join-denied`,
 * `molecule:presence`) are consumed internally and NEVER dispatched to
 * app-level `on()` handlers.
 *
 * @module
 */

import type {
  ConnectionOptions,
  ConnectionState,
  ConnectionStateHandler,
  PresenceChangeHandler,
  PresenceInfo,
  RealtimeClientProvider,
  RealtimeEventHandler,
} from '@molecule/app-realtime'

import { SseRequestError } from './errors.js'
import type {
  BufferedEvent,
  SseClientProvider,
  SseConfig,
  SseConnection,
  SseErrorHandler,
  SseEventListener,
  SseEventSource,
  SseEventSourceConstructor,
  SseMessageEvent,
  SseRequestFailure,
} from './types.js'
import {
  backoffDelay,
  buildStreamUrl,
  isRecord,
  parseEventData,
  resolveStreamTarget,
} from './utilities.js'

/**
 * Default path of the SSE endpoint: the default `path` of
 * `@molecule/api-realtime-sse`. Override with `createSseProvider({ path })`.
 */
export const SSE_DEFAULT_PATH = '/sse'

// ---------------------------------------------------------------------------
// Reserved protocol events (pinned contract with @molecule/api-realtime-sse)
// ---------------------------------------------------------------------------

/** Server → client: first event of every stream. Payload `{ clientId }`. */
const EVENT_CONNECTED = 'connected'
/** Client → server: request to join a room. Payload `{ room }`. */
const EVENT_JOIN = 'molecule:join'
/** Client → server: request to leave a room. Payload `{ room }`. */
const EVENT_LEAVE = 'molecule:leave'
/** Client → server: send an event to a room. Payload `{ room, event, data }`. */
const EVENT_ROOM_SEND = 'molecule:room-send'
/** Server → client: a join was confirmed. Payload `{ room }`. */
const EVENT_JOINED = 'molecule:joined'
/** Server → client: the client left (or was removed from) a room. Payload `{ room }`. */
const EVENT_LEFT = 'molecule:left'
/** Server → client: a join was denied. Payload `{ room, reason? }`. */
const EVENT_JOIN_DENIED = 'molecule:join-denied'
/** Server → client: presence update for a room. Payload `{ room, presence }`. */
const EVENT_PRESENCE = 'molecule:presence'
/** Prefix marking the reserved molecule protocol namespace. */
const RESERVED_PREFIX = 'molecule:'
/** The `EventSource` lifecycle event fired when the stream fails. */
const STREAM_ERROR = 'error'

/**
 * Event names the provider itself listens for on every stream. `EventSource`
 * has no catch-all listener: each named event needs its own.
 */
const PROTOCOL_STREAM_EVENTS: readonly string[] = [
  EVENT_CONNECTED,
  EVENT_JOINED,
  EVENT_LEFT,
  EVENT_JOIN_DENIED,
  EVENT_PRESENCE,
  STREAM_ERROR,
]

/** `ConnectionOptions.reconnectDelay` default, in milliseconds. */
const DEFAULT_RECONNECT_DELAY = 1000
/** `ConnectionOptions.maxRetries` default. */
const DEFAULT_MAX_RETRIES = 10
/** `SseConfig.maxReconnectDelay` default, in milliseconds. */
const DEFAULT_MAX_RECONNECT_DELAY = 30_000
/** `SseConfig.requestTimeout` default, in milliseconds. */
const DEFAULT_REQUEST_TIMEOUT = 10_000
/** `SseConfig.maxBufferSize` default. */
const DEFAULT_MAX_BUFFER_SIZE = 100

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

/** A joinRoom() promise awaiting server confirmation ('molecule:joined' / 'molecule:join-denied'). */
interface PendingJoin {
  /** The promise returned to the joinRoom() caller. */
  promise: Promise<void>
  /** Resolves the promise (join confirmed). */
  resolve: () => void
  /** Rejects the promise (join denied / request failed / connection torn down). */
  reject: (error: Error) => void
}

/** One client-to-server POST waiting in the outbox. */
type OutboundRequest =
  | { kind: 'join'; room: string }
  | { kind: 'leave'; room: string }
  | { kind: 'send'; buffered: BufferedEvent }

/** Loosely-typed shape of an incoming reserved-protocol payload. */
interface ProtocolPayload {
  room?: unknown
  reason?: unknown
  presence?: unknown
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
  const { room }: ProtocolPayload = data
  return typeof room === 'string' ? room : undefined
}

/**
 * Whether a scope (the global object) has an `EventSource` constructor.
 *
 * @param scope - The object to look on.
 * @returns `true` when `scope.EventSource` is a constructor.
 */
function hasEventSource(scope: object): scope is { EventSource: SseEventSourceConstructor } {
  return 'EventSource' in scope && typeof scope.EventSource === 'function'
}

/**
 * Picks the `EventSource` implementation: the configured one, else the
 * runtime's own. Read when a connection is opened — never at import — so the
 * module loads in a runtime that has none (server-side rendering).
 *
 * @param config - The provider configuration.
 * @returns The `EventSource` constructor.
 * @throws {Error} If none is configured and the runtime has no `EventSource`.
 */
function resolveEventSource(config: SseConfig): SseEventSourceConstructor {
  if (config.eventSource) return config.eventSource
  const scope: object = globalThis
  if (hasEventSource(scope)) return scope.EventSource
  throw new Error(
    '@molecule/app-realtime-sse: this runtime has no EventSource. Browsers have one; in React Native, Node ' +
      'or server-side rendering pass an implementation: createSseProvider({ eventSource }).',
  )
}

/**
 * The POST body for one outbound request, in the shape
 * `@molecule/api-realtime-sse` reads: `{ clientId, event, data }`.
 *
 * @param request - The outbound request.
 * @param clientId - The current stream's client id.
 * @returns The JSON-serializable body.
 */
function toRequestBody(request: OutboundRequest, clientId: string): Record<string, unknown> {
  if (request.kind === 'join') {
    return { clientId, event: EVENT_JOIN, data: { room: request.room } }
  }
  if (request.kind === 'leave') {
    return { clientId, event: EVENT_LEAVE, data: { room: request.room } }
  }
  const { roomId, event, data } = request.buffered
  if (roomId !== undefined) {
    return { clientId, event: EVENT_ROOM_SEND, data: { room: roomId, event, data } }
  }
  return { clientId, event, data }
}

/**
 * Names an outbound request as the call the app made, for error messages.
 *
 * @param request - The outbound request.
 * @returns E.g. `sendTo("room", "event")`.
 */
function describeRequest(request: OutboundRequest): string {
  if (request.kind === 'join') return `joinRoom("${request.room}")`
  if (request.kind === 'leave') return `leaveRoom("${request.room}")`
  const { roomId, event } = request.buffered
  return roomId === undefined ? `send("${event}")` : `sendTo("${roomId}", "${event}")`
}

/**
 * Reads a failed response's body without letting a broken body hide the
 * status.
 *
 * @param response - The non-2xx response.
 * @returns The body text, or `''` when it could not be read.
 */
async function readBody(response: Response): Promise<string> {
  try {
    return await response.text()
  } catch (_error) {
    // Intentional: the status alone still describes the failure; the caller
    // reports it with an empty body.
    return ''
  }
}

// ---------------------------------------------------------------------------
// Connection instance
// ---------------------------------------------------------------------------

/**
 * Creates an SseConnection backed by a real `EventSource` stream.
 *
 * @param url - The server URL. `''` or `'/'` connects same-origin, anything
 *   else is the API's base URL; the endpoint path is appended.
 * @param connectionOptions - Connection configuration from the core interface.
 * @param config - SSE-specific configuration.
 * @returns An SseConnection whose stream is opening.
 * @throws {Error} If the runtime has no `EventSource` and none is configured,
 *   or `auth` uses a key the server reserves.
 */
function createConnectionInstance(
  url: string,
  connectionOptions: ConnectionOptions,
  config: SseConfig,
): SseConnection {
  const autoReconnect = connectionOptions.autoReconnect ?? true
  const reconnectDelay = connectionOptions.reconnectDelay ?? DEFAULT_RECONNECT_DELAY
  const maxRetries = connectionOptions.maxRetries ?? DEFAULT_MAX_RETRIES
  const maxReconnectDelay = config.maxReconnectDelay ?? DEFAULT_MAX_RECONNECT_DELAY
  const requestTimeout = config.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT
  const bufferEnabled = config.bufferEvents ?? true
  const maxBufferSize = config.maxBufferSize ?? DEFAULT_MAX_BUFFER_SIZE
  const withCredentials = config.withCredentials ?? false

  const EventSourceImpl = resolveEventSource(config)
  const target = resolveStreamTarget(url, config.path ?? SSE_DEFAULT_PATH, connectionOptions.auth)

  // EventSource cannot send headers, so the handshake token travels in the
  // subscribe URL. The server then requires every POST to repeat it; a header
  // keeps it out of one more logged URL.
  const requestHeaders: Record<string, string> = { 'Content-Type': 'application/json' }
  if (target.token !== undefined) requestHeaders.Authorization = `Bearer ${target.token}`

  let state: ConnectionState = 'connecting'
  let hasConnectedOnce = false
  /** Terminal: disconnect() was called, or reconnection gave up. */
  let closed = false
  let manuallyDisconnected = false

  /** The open stream, if any. */
  let source: SseEventSource | undefined
  /** The current stream's client id — set by its `connected` event. */
  let clientId: string | undefined
  let lastEventId = target.lastEventId
  /** Consecutive failed attempts since the last `connected` event. */
  let retryCount = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined

  /** POSTs not sent yet, oldest first. Delivered one at a time, in order. */
  let outbox: OutboundRequest[] = []
  let pumping = false
  let activeRequest: AbortController | undefined

  /** Rooms the app wants to be in — re-joined on every (re)connect. */
  const desiredRooms = new Set<string>()
  /** Rooms the server has confirmed via 'molecule:joined'. Cleared when the stream drops. */
  const confirmedRooms = new Set<string>()
  const pendingJoins = new Map<string, PendingJoin>()
  const eventHandlers = new Map<string, Set<RealtimeEventHandler>>()
  const presenceMap = new Map<string, PresenceInfo[]>()
  const presenceChangeHandlers: PresenceChangeHandler[] = []
  const reconnectHandlers: Array<() => void> = []
  const stateChangeHandlers: ConnectionStateHandler[] = []
  const errorHandlers: SseErrorHandler[] = []
  /** The listener registered on the open stream for each event name. */
  const sourceListeners = new Map<string, SseEventListener>()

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
   * Reports a failure that has no promise to reject. With no handler
   * registered it is written to the console, so a failed send is never silent.
   *
   * @param error - The failure.
   */
  function notifyError(error: Error): void {
    const handlers = config.onError ? [config.onError, ...errorHandlers] : [...errorHandlers]
    if (handlers.length === 0) {
      console.warn(`[realtime] ${error.message}`)
      return
    }
    for (const handler of handlers) {
      handler(error)
    }
  }

  /**
   * Rejects every pending joinRoom() promise.
   *
   * @param reason - Builds the rejection message for a room.
   */
  function rejectPendingJoins(reason: (roomId: string) => string): void {
    const pending = [...pendingJoins]
    pendingJoins.clear()
    for (const [roomId, join] of pending) {
      join.reject(new Error(reason(roomId)))
    }
  }

  /**
   * Marks a room as joined (server-confirmed) and resolves any pending
   * joinRoom() promise for it.
   *
   * @param room - The room name.
   */
  function handleJoined(room: string): void {
    desiredRooms.add(room)
    confirmedRooms.add(room)
    const pending = pendingJoins.get(room)
    if (pending) {
      pendingJoins.delete(room)
      pending.resolve()
    }
  }

  /**
   * Marks a room as left (client-initiated confirmation or server-initiated
   * removal) and clears its local presence. Server-initiated removals also
   * untrack the room so it is not re-joined on reconnect.
   *
   * @param room - The room name.
   */
  function handleLeft(room: string): void {
    desiredRooms.delete(room)
    confirmedRooms.delete(room)
    presenceMap.delete(room)
  }

  /**
   * Rejects any pending joinRoom() promise for a denied room and untracks
   * it (a denied join would be denied again on reconnect, so it is not
   * re-attempted automatically). A denial nobody is awaiting — a room the
   * server refused to RE-join after a reconnect — is reported to the error
   * handlers instead, so losing a room is never silent.
   *
   * @param room - The room name.
   * @param reason - The server-provided denial reason, if any.
   */
  function handleJoinDenied(room: string, reason: string | undefined): void {
    desiredRooms.delete(room)
    confirmedRooms.delete(room)
    const pending = pendingJoins.get(room)
    if (pending) {
      pendingJoins.delete(room)
      pending.reject(new Error(reason ?? `Join denied for room "${room}"`))
      return
    }
    notifyError(
      new Error(
        `@molecule/app-realtime-sse: the server denied re-joining room "${room}" (${reason ?? 'no reason given'}). ` +
          'Events for that room no longer arrive.',
      ),
    )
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
   * are consumed internally (join/leave confirmations, denials, presence);
   * unknown reserved events are ignored; everything else is dispatched to
   * handlers registered via on(). Reserved events never reach app handlers.
   *
   * @param event - The incoming event name.
   * @param data - The parsed event payload.
   */
  function handleIncoming(event: string, data: unknown): void {
    if (event === EVENT_PRESENCE) {
      const room = roomOf(data)
      if (room !== undefined && isRecord(data)) {
        const { presence }: ProtocolPayload = data
        handlePresence(room, Array.isArray(presence) ? (presence as PresenceInfo[]) : [])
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
        const { reason }: ProtocolPayload = data
        handleJoinDenied(room, typeof reason === 'string' ? reason : undefined)
      }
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
  // Outbox — client-to-server POSTs, one at a time, in order
  // -------------------------------------------------------------------------

  /**
   * Handles a POST that failed.
   *
   * @param request - The request that was being delivered.
   * @param error - The failure.
   * @param superseded - Whether the stream the request was sent for has
   *   since dropped (its client id is no longer current).
   */
  function handleRequestFailure(
    request: OutboundRequest,
    error: SseRequestError,
    superseded: boolean,
  ): void {
    if (superseded && request.kind !== 'send') {
      // The stream dropped under the request. A join is requested again on
      // the next stream (the room is still wanted, its promise still
      // pending); a leave is moot — the server forgot the old stream's rooms.
      return
    }
    if (request.kind === 'join') {
      const pending = pendingJoins.get(request.room)
      if (pending) {
        // The caller is told this join failed, so the room is untracked too:
        // joining it quietly on a later reconnect would contradict that.
        pendingJoins.delete(request.room)
        desiredRooms.delete(request.room)
        pending.reject(error)
      }
    }
    notifyError(error)
  }

  /**
   * POSTs one request to the endpoint. Never throws: a failure is routed to
   * {@link handleRequestFailure}.
   *
   * @param request - The request to deliver.
   * @param id - The client id of the stream it is sent for.
   */
  async function deliver(request: OutboundRequest, id: string): Promise<void> {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, requestTimeout)
    activeRequest = controller
    let failure: SseRequestFailure | undefined
    try {
      const response = await fetch(target.endpoint, {
        method: 'POST',
        headers: requestHeaders,
        // Join guards may authenticate from the session cookie the stream was
        // opened with; the server requires the POST to carry the same one.
        credentials: withCredentials ? 'include' : 'same-origin',
        body: JSON.stringify(toRequestBody(request, id)),
        signal: controller.signal,
      })
      if (!response.ok) {
        failure = { status: response.status, rawBody: await readBody(response) }
      }
    } catch (error) {
      failure = timedOut ? { cause: error, timedOutAfter: requestTimeout } : { cause: error }
    } finally {
      clearTimeout(timer)
      if (activeRequest === controller) activeRequest = undefined
    }
    // After disconnect() the app has walked away: the aborted request is not
    // a failure to report.
    if (!failure || manuallyDisconnected) return
    handleRequestFailure(
      request,
      new SseRequestError(request.kind, describeRequest(request), target.endpoint, failure),
      clientId !== id,
    )
  }

  /**
   * Delivers the outbox in order while the stream is connected. Stops when
   * the stream drops; the next `connected` event starts it again.
   */
  async function drain(): Promise<void> {
    try {
      while (outbox.length > 0) {
        const id = clientId
        if (id === undefined) break
        const request = outbox.shift()
        if (request) await deliver(request, id)
      }
    } finally {
      pumping = false
    }
  }

  /** Starts delivering the outbox unless a delivery loop is already running. */
  function pump(): void {
    if (pumping) return
    pumping = true
    void drain()
  }

  /**
   * Queues an app event. Connected: it is POSTed after everything queued
   * before it. Not connected: it is buffered for the next (re)connect when
   * buffering is enabled and the buffer has room, and dropped otherwise.
   *
   * @param buffered - The event to send.
   */
  function queueSend(buffered: BufferedEvent): void {
    if (closed) return
    if (clientId === undefined) {
      const waiting = outbox.filter((request) => request.kind === 'send').length
      if (!bufferEnabled || waiting >= maxBufferSize) return
      outbox.push({ kind: 'send', buffered })
      return
    }
    outbox.push({ kind: 'send', buffered })
    pump()
  }

  // -------------------------------------------------------------------------
  // Stream wiring
  // -------------------------------------------------------------------------

  /**
   * Handles the `connected` handshake of a new stream: adopts its client id,
   * requests every desired room again (server room membership belongs to a
   * stream and does not survive it), then delivers the buffered events.
   *
   * @param id - The client id the server assigned to this stream.
   */
  function handleConnected(id: string): void {
    const isReconnect = hasConnectedOnce
    hasConnectedOnce = true
    clientId = id
    retryCount = 0
    const joins: OutboundRequest[] = [...desiredRooms].map((room) => ({ kind: 'join', room }))
    outbox = [...joins, ...outbox]
    setState('connected')
    pump()
    if (isReconnect) {
      for (const handler of [...reconnectHandlers]) {
        handler()
      }
    }
  }

  /**
   * Handles one event from the open stream.
   *
   * @param name - The event name the listener was registered for.
   * @param event - The dispatched event.
   */
  function handleStreamEvent(name: string, event: SseMessageEvent): void {
    if (typeof event.data !== 'string') {
      // A lifecycle event (no payload). `error` means the stream failed; a
      // server-sent event that is merely NAMED `error` has a payload and is
      // dispatched below like any other.
      if (name === STREAM_ERROR) handleStreamFailure()
      return
    }
    if (typeof event.lastEventId === 'string' && event.lastEventId !== '') {
      lastEventId = event.lastEventId
    }
    const data = parseEventData(event.data)
    if (name === EVENT_CONNECTED && clientId === undefined) {
      // Only the FIRST `connected` of a stream is the handshake; an app event
      // of the same name later on the stream is dispatched normally.
      if (isRecord(data) && typeof data.clientId === 'string' && data.clientId !== '') {
        handleConnected(data.clientId)
        return
      }
    }
    handleIncoming(name, data)
  }

  /**
   * Listens for a named event on the open stream (once per name).
   *
   * @param name - The event name.
   */
  function listen(name: string): void {
    const stream = source
    if (!stream || sourceListeners.has(name)) return
    const listener: SseEventListener = (event) => {
      // A stream this connection has already closed or replaced has nothing
      // more to say.
      if (source === stream) handleStreamEvent(name, event)
    }
    sourceListeners.set(name, listener)
    stream.addEventListener(name, listener)
  }

  /**
   * Stops listening for a named event on the open stream.
   *
   * @param name - The event name.
   */
  function unlisten(name: string): void {
    const listener = sourceListeners.get(name)
    if (!source || !listener) return
    source.removeEventListener(name, listener)
    sourceListeners.delete(name)
  }

  /** Opens a stream and listens for the protocol events and every app event. */
  function openStream(): void {
    source = new EventSourceImpl(buildStreamUrl(target.endpoint, target.params, lastEventId), {
      withCredentials,
    })
    for (const name of PROTOCOL_STREAM_EVENTS) listen(name)
    for (const name of eventHandlers.keys()) listen(name)
  }

  /** Closes the open stream, if any, and detaches its listeners. */
  function closeStream(): void {
    const stream = source
    if (!stream) return
    source = undefined
    for (const [name, listener] of sourceListeners) {
      stream.removeEventListener(name, listener)
    }
    sourceListeners.clear()
    stream.close()
  }

  /**
   * Handles a failed stream: closes it (so the browser's own retry never
   * races this one), then either schedules a reconnect with backoff or, when
   * reconnection is off or exhausted, ends the connection.
   */
  function handleStreamFailure(): void {
    closeStream()
    clientId = undefined
    // Server-side membership is gone; desiredRooms is kept for re-join.
    confirmedRooms.clear()
    // Join/leave requests are rebuilt from desiredRooms on the next stream;
    // unsent app events stay buffered under the buffering policy.
    const sends = outbox.filter((request) => request.kind === 'send')
    outbox = bufferEnabled ? sends.slice(0, maxBufferSize) : []

    if (!autoReconnect || retryCount >= maxRetries) {
      closed = true
      outbox = []
      setState('disconnected')
      rejectPendingJoins(
        (roomId) => `Connection lost before join for room "${roomId}" was confirmed`,
      )
      return
    }

    retryCount += 1
    // A stream that never connected is still 'connecting', not 'reconnecting'.
    setState(hasConnectedOnce ? 'reconnecting' : 'connecting')
    // A state handler may have called disconnect().
    if (closed) return
    const delay = backoffDelay(retryCount, reconnectDelay, maxReconnectDelay, Math.random())
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      if (!closed) openStream()
    }, delay)
  }

  // -------------------------------------------------------------------------
  // Instance
  // -------------------------------------------------------------------------

  const connection: SseConnection = {
    // -- Rooms ---------------------------------------------------------------

    /**
     * Joins a room. Resolves when the server confirms with 'molecule:joined'
     * on the stream; rejects with the server's reason on
     * 'molecule:join-denied', or with an SseRequestError when the join POST
     * itself fails. While disconnected the join is deferred — the promise
     * stays pending and the request is sent on (re)connect.
     */
    joinRoom(roomId: string): Promise<void> {
      if (closed) {
        const refused = Promise.reject<void>(
          new Error(
            `@molecule/app-realtime-sse: cannot join room "${roomId}": the connection is closed. ` +
              'Open a new one with connect().',
          ),
        )
        refused.catch((_error) => {
          /* intentionally ignored — see the pending-join comment below */
        })
        return refused
      }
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
      if (clientId !== undefined) {
        outbox.push({ kind: 'join', room: roomId })
        pump()
      }
      return promise
    },

    /**
     * Leaves a room: untracks it locally, clears its presence, POSTs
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
      desiredRooms.delete(roomId)
      confirmedRooms.delete(roomId)
      presenceMap.delete(roomId)
      if (clientId !== undefined) {
        outbox.push({ kind: 'leave', room: roomId })
        pump()
      }
      return Promise.resolve()
    },

    // -- Messaging -----------------------------------------------------------

    /**
     * POSTs an event to the server when connected; otherwise buffers it
     * (config.bufferEvents, default true) up to config.maxBufferSize
     * (default 100) for delivery on (re)connect. Events beyond the buffer
     * cap — or any event while buffering is disabled — are dropped.
     */
    send(event: string, data: unknown): void {
      queueSend({ event, data })
    },

    /**
     * Sends an event to a specific room by wrapping it in the reserved
     * 'molecule:room-send' protocol event. The server only accepts it if
     * this client has (protocol-)joined the room. Buffered while
     * disconnected, same policy as send().
     */
    sendTo(roomId: string, event: string, data: unknown): void {
      queueSend({ event, data, roomId })
    },

    // -- Event listening -----------------------------------------------------

    on(event: string, handler: RealtimeEventHandler): void {
      let handlers = eventHandlers.get(event)
      if (!handlers) {
        handlers = new Set()
        eventHandlers.set(event, handlers)
      }
      handlers.add(handler)
      // EventSource delivers a named event only to a listener for that name.
      listen(event)
    },

    off(event: string, handler?: RealtimeEventHandler): void {
      const handlers = eventHandlers.get(event)
      if (!handlers) return
      if (handler) {
        handlers.delete(handler)
        if (handlers.size > 0) return
      }
      eventHandlers.delete(event)
      // The provider's own listeners (the protocol events) stay on the stream.
      if (!PROTOCOL_STREAM_EVENTS.includes(event)) unlisten(event)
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
     * Closes the stream and performs full local cleanup: the reconnect timer
     * and any in-flight POST are cancelled, pending joins are rejected, and
     * all rooms, presence, handlers, and buffered events are cleared.
     * Terminal — create a new connection via the provider to reconnect.
     */
    disconnect(): void {
      manuallyDisconnected = true
      closed = true
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer)
        reconnectTimer = undefined
      }
      closeStream()
      activeRequest?.abort()
      clientId = undefined
      outbox = []
      setState('disconnected')
      rejectPendingJoins(
        (roomId) => `Connection disconnected before join for room "${roomId}" was confirmed`,
      )
      desiredRooms.clear()
      confirmedRooms.clear()
      presenceMap.clear()
      eventHandlers.clear()
      presenceChangeHandlers.length = 0
      reconnectHandlers.length = 0
      stateChangeHandlers.length = 0
      errorHandlers.length = 0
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

    // -- SSE-specific --------------------------------------------------------

    getClientId(): string | undefined {
      return clientId
    },

    getLastEventId(): string | undefined {
      return lastEventId
    },

    onError(handler: SseErrorHandler): void {
      errorHandlers.push(handler)
    },

    // -- Internal methods (introspection / simulation hooks) ------------------

    _getUrl(): string {
      return url
    },

    _getOptions(): ConnectionOptions {
      return { ...connectionOptions }
    },

    _getConfig(): SseConfig {
      return { ...config }
    },

    _getJoinedRooms(): Set<string> {
      // Tracked (desired) rooms — the set re-joined on reconnect. Server
      // confirmations are tracked separately via the pending join promises.
      return new Set(desiredRooms)
    },

    _getBufferedEvents(): BufferedEvent[] {
      const events: BufferedEvent[] = []
      for (const request of outbox) {
        if (request.kind === 'send') events.push(request.buffered)
      }
      return events
    },

    _triggerEvent(event: string, data: unknown): void {
      // Routed through the same pipeline as a real incoming stream event —
      // reserved 'molecule:*' events are consumed by the protocol handlers
      // and never reach app-level handlers.
      handleIncoming(event, data)
    },

    _setPresence(roomId: string, presence: PresenceInfo[]): void {
      handlePresence(roomId, presence)
    },

    _setState(newState: ConnectionState): void {
      // Overrides the local state machine only — the stream is not touched.
      // Useful for tests and bindings simulating transitions.
      setState(newState)
    },

    _triggerReconnect(): void {
      // Simulates the reconnect notification only (state + handlers). The
      // real reconnect path (a new stream's `connected` event after a drop)
      // additionally re-joins desired rooms and delivers the buffer.
      setState('connected')
      for (const handler of [...reconnectHandlers]) {
        handler()
      }
    },

    _flushBuffer(): BufferedEvent[] {
      // Drains the undelivered events WITHOUT POSTing them — the provider
      // itself delivers them on (re)connect, so this is only for callers that
      // want to take over delivery (or inspect-and-clear in tests).
      const flushed = connection._getBufferedEvents()
      outbox = outbox.filter((request) => request.kind !== 'send')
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

  openStream()

  return connection
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

/**
 * Creates a Server-Sent Events realtime client provider backed by the
 * runtime's `EventSource` and `fetch`.
 *
 * `connect()` resolves immediately with the connection object in the
 * `'connecting'` state — the UI is never blocked on server availability; use
 * `onStateChange()` to observe the transition to `'connected'`. It rejects
 * only for a mistake no retry can fix: a runtime with no `EventSource` and
 * none configured, or an `auth` key the server reserves.
 *
 * @param config - Optional SSE-specific configuration.
 * @returns A `RealtimeClientProvider` backed by a real `EventSource` stream.
 */
export function createSseProvider(config: SseConfig = {}): SseClientProvider {
  return {
    connect(url: string, options: ConnectionOptions = {}): Promise<SseConnection> {
      // The executor turns a configuration error thrown while opening the
      // stream into a rejection.
      return new Promise<SseConnection>((resolve) => {
        resolve(createConnectionInstance(url, options, config))
      })
    },
  }
}

/** Default Server-Sent Events realtime client provider instance. */
export const provider: RealtimeClientProvider = createSseProvider()
