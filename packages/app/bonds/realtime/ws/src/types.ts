/**
 * Browser WebSocket realtime provider configuration and extended types.
 *
 * The provider owns a standard `WebSocket`; the `_`-prefixed internals on
 * {@link WsConnection} are introspection and simulation hooks (used by tests
 * and framework bindings), not the wiring surface.
 *
 * @module
 */

import type {
  ConnectionOptions,
  ConnectionState,
  ConnectionStateHandler,
  PresenceChangeHandler,
  PresenceInfo,
  RealtimeConnection,
  RealtimeEventHandler,
} from '@molecule/app-realtime'

// ---------------------------------------------------------------------------
// WebSocket shape (the part of the standard API this bond uses)
// ---------------------------------------------------------------------------

/**
 * The WebSocket events this bond listens to.
 */
export type WebSocketEventType = 'open' | 'message' | 'close' | 'error'

/**
 * The event object a WebSocket listener receives, reduced to the fields this
 * bond reads.
 */
export interface WebSocketEventLike {
  /** The event type (`'open'`, `'message'`, `'close'` or `'error'`). */
  readonly type: string
  /** The payload of a `'message'` event: a string for a text frame. */
  readonly data?: unknown
}

/**
 * The part of a standard `WebSocket` instance this bond uses. The browser's
 * `WebSocket`, React Native's, Node's global one (Node 22+) and the `ws`
 * package's client all satisfy it.
 */
export interface WebSocketLike {
  /** The standard ready state: `0` connecting, `1` open, `2` closing, `3` closed. */
  readonly readyState: number

  /**
   * Sends one text frame.
   *
   * @param data - The frame's text.
   */
  send(data: string): void

  /**
   * Closes the socket.
   *
   * @param code - The close code (`1000` for a normal closure).
   * @param reason - A short human-readable reason.
   */
  close(code?: number, reason?: string): void

  /**
   * Registers a listener for one of the socket's events.
   *
   * @param type - The event to listen for.
   * @param listener - Called with each event.
   */
  addEventListener(type: WebSocketEventType, listener: (event: WebSocketEventLike) => void): void

  /**
   * Removes a listener registered with `addEventListener`.
   *
   * @param type - The event the listener was registered for.
   * @param listener - The listener to remove.
   */
  removeEventListener(type: WebSocketEventType, listener: (event: WebSocketEventLike) => void): void
}

/**
 * A constructor that opens a WebSocket, called as the standard
 * `new WebSocket(url, protocols?)`.
 */
export type WebSocketConstructor = new (url: string, protocols?: string | string[]) => WebSocketLike

// ---------------------------------------------------------------------------
// Provider config
// ---------------------------------------------------------------------------

/**
 * WebSocket-specific configuration for the realtime provider. Every field is
 * optional; times are in milliseconds.
 */
export interface WsConfig {
  /**
   * The origin relative `connect()` URLs resolve against — set it when the
   * API lives on another origin than the page (`'https://api.example.com'`).
   * `http(s)://` and `ws(s)://` are both accepted (`https` connects as `wss`).
   * Defaults to the page's own origin; a runtime with no page origin (SSR,
   * React Native) needs this or an absolute URL passed to `connect()`.
   */
  baseUrl?: string

  /**
   * The endpoint path used by `connect('')` and `connect('/')`. Defaults to
   * {@link WS_DEFAULT_PATH} (`'/realtime'`). `@molecule/api-realtime-ws`
   * accepts a WebSocket upgrade on any path of the server it is attached to,
   * so this only has to be a path your dev proxy and production router send
   * to the API.
   */
  path?: string

  /**
   * WebSocket subprotocols, passed through as the constructor's second
   * argument. Omitted by default.
   */
  protocols?: string | string[]

  /**
   * The WebSocket constructor to use instead of the global `WebSocket` — for
   * a runtime without one (Node before 22: pass the `ws` package's
   * `WebSocket`) or for tests.
   */
  webSocketImpl?: WebSocketConstructor

  /**
   * Whether to queue events sent while the connection cannot deliver them
   * (disconnected, reconnecting, or waiting for a room join to be confirmed)
   * and send them, in order, once it can. With `false` an event is sent
   * immediately when the socket is open and dropped otherwise.
   * Defaults to `true`.
   */
  bufferEvents?: boolean

  /**
   * Maximum number of events to queue. Events beyond it are dropped.
   * Defaults to `100`.
   */
  maxBufferSize?: number

  /**
   * Upper bound for the delay between two reconnect attempts. The delay
   * starts at `ConnectionOptions.reconnectDelay` and grows by
   * {@link WsConfig.backoffFactor} per failed attempt up to this value.
   * Defaults to `30000`.
   */
  maxReconnectDelay?: number

  /**
   * Multiplier applied to the reconnect delay after each failed attempt.
   * `1` keeps the delay constant. Defaults to `2`.
   */
  backoffFactor?: number

  /**
   * How much of each reconnect delay is randomized, from `0` (none) to `1`
   * (anywhere between zero and the full delay), so the clients of a restarted
   * server do not all reconnect in the same instant. Defaults to `0.5`: each
   * delay lands between 50% and 100% of its computed value.
   */
  jitter?: number

  /**
   * How long a socket may stay in the connecting state before the attempt is
   * abandoned and counted as failed. `0` waits for the runtime's own limit.
   * Defaults to `20000`.
   */
  connectTimeout?: number

  /**
   * How often a `molecule:ping` frame is sent while connected, which keeps an
   * idle connection from being closed by a proxy or load balancer. `0`
   * disables the heartbeat. Defaults to `25000`.
   */
  heartbeatInterval?: number

  /**
   * How long to wait for any frame from the server after a ping before the
   * connection is treated as dead and reconnected. The check only starts once
   * the server has answered a ping with `molecule:pong` on the current
   * socket, so a server that does not answer pings never causes a reconnect.
   * `0` disables the check. Defaults to `10000`.
   */
  heartbeatTimeout?: number

  /**
   * How long queued events wait for the server to confirm the room joins that
   * were sent before them. The server only accepts an event for a room once
   * the join is confirmed, so on (re)connect the queue is held until every
   * join has its answer; after this long it is sent anyway. `0` never holds.
   * Defaults to `5000`.
   */
  sendHoldTimeout?: number
}

// ---------------------------------------------------------------------------
// Buffered event
// ---------------------------------------------------------------------------

/**
 * An event that was sent while the connection could not deliver it and is
 * queued for delivery (when `bufferEvents` is enabled). The provider sends
 * the queue over the socket, in order, once the connection is open and its
 * room joins are confirmed.
 */
export interface BufferedEvent {
  /** The target room, or `undefined` for events sent with `send()`. */
  roomId?: string
  /** The event name. */
  event: string
  /** The event payload. */
  data: unknown
}

// ---------------------------------------------------------------------------
// Extended connection (introspection / simulation internals)
// ---------------------------------------------------------------------------

/**
 * Extended connection instance exposing internal methods.
 *
 * The provider itself owns the WebSocket — transport, protocol frames,
 * reconnect-rejoin, heartbeat and queuing are all handled internally. These
 * `_`-prefixed methods exist for introspection (tests, devtools) and for
 * simulating transitions without a live server; they are NOT required to
 * wire the connection.
 */
export interface WsConnection extends RealtimeConnection {
  /**
   * Returns the URL passed to `connect()`, exactly as given. The resolved
   * endpoint (with `ConnectionOptions.auth` in its query string) is never
   * exposed.
   *
   * @returns The connection URL string.
   */
  _getUrl(): string

  /**
   * Returns the connection options used to establish this connection.
   *
   * @returns A copy of the connection options.
   */
  _getOptions(): ConnectionOptions

  /**
   * Returns the WebSocket-specific configuration.
   *
   * @returns A copy of the provider configuration.
   */
  _getConfig(): WsConfig

  /**
   * Returns the tracked (desired) rooms — every room requested via
   * `joinRoom()` (or confirmed by the server) and not yet left. This is the
   * set re-joined on reconnect; server confirmation status is tracked
   * separately via the pending join promises.
   *
   * @returns A copy of the tracked rooms set.
   */
  _getJoinedRooms(): Set<string>

  /**
   * Returns the queued events (sent while the connection could not deliver
   * them).
   *
   * @returns A copy of the queued events array.
   */
  _getBufferedEvents(): BufferedEvent[]

  /**
   * Routes an event through the same pipeline as a real incoming frame:
   * reserved `molecule:*` protocol events are consumed internally
   * (presence/join/leave state updates) and never reach app-level handlers;
   * everything else is dispatched to handlers registered via `on()`.
   * Useful for simulating server events in tests.
   *
   * @param event - The event name.
   * @param data - The event payload.
   */
  _triggerEvent(event: string, data: unknown): void

  /**
   * Updates the presence list for a room and notifies presence change
   * handlers, whether or not the room is tracked (a real `molecule:presence`
   * frame is ignored for a room this connection is not in).
   *
   * @param roomId - The room whose presence changed.
   * @param presence - The updated presence list.
   */
  _setPresence(roomId: string, presence: PresenceInfo[]): void

  /**
   * Overrides the reported connection state and notifies state change
   * handlers. Does NOT touch the underlying socket — the real state is
   * driven by the socket's own lifecycle events, and sending still depends
   * on the socket actually being open. Useful for simulating transitions in
   * tests.
   *
   * @param state - The new connection state.
   */
  _setState(state: ConnectionState): void

  /**
   * Simulates a reconnect notification: sets the state to `'connected'` and
   * fires all reconnect handlers. The REAL reconnect path (the socket opening
   * again after a drop) additionally re-joins all tracked rooms and sends the
   * queued events.
   */
  _triggerReconnect(): void

  /**
   * Empties the queue WITHOUT sending it — the provider itself sends the
   * queue over the socket, so this exists only for callers that want to take
   * over delivery or inspect-and-clear in tests.
   *
   * @returns The array of removed queued events.
   */
  _flushBuffer(): BufferedEvent[]

  /**
   * Marks a room as joined — the same handler the reserved `molecule:joined`
   * frame runs: tracks the room and resolves any pending `joinRoom()` promise
   * for it.
   *
   * @param roomId - The room name.
   */
  _confirmJoin(roomId: string): void

  /**
   * Marks a room as left — the same handler the reserved `molecule:left`
   * frame runs: untracks the room and clears its local presence, unless a
   * newer `joinRoom()` for it is still waiting for its answer.
   *
   * @param roomId - The room name.
   */
  _confirmLeave(roomId: string): void

  /**
   * Returns all registered event handler entries.
   *
   * @returns A map of event names to handler sets.
   */
  _getEventHandlers(): Map<string, Set<RealtimeEventHandler>>

  /**
   * Returns all registered presence change handlers.
   *
   * @returns A copy of the presence change handlers array.
   */
  _getPresenceChangeHandlers(): PresenceChangeHandler[]

  /**
   * Returns all registered reconnect handlers.
   *
   * @returns A copy of the reconnect handlers array.
   */
  _getReconnectHandlers(): Array<() => void>

  /**
   * Returns all registered connection state change handlers.
   *
   * @returns A copy of the state change handlers array.
   */
  _getStateChangeHandlers(): ConnectionStateHandler[]
}
