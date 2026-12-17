/**
 * SSE realtime provider configuration and extended types.
 *
 * The provider owns a real `EventSource` stream plus the `fetch` POSTs that
 * carry client-to-server messages; the `_`-prefixed internals on
 * {@link SseConnection} are introspection and simulation hooks (used by tests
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
  RealtimeClientProvider,
  RealtimeConnection,
  RealtimeEventHandler,
} from '@molecule/app-realtime'

// ---------------------------------------------------------------------------
// EventSource (structural — the provider never depends on DOM typings)
// ---------------------------------------------------------------------------

/**
 * The part of an `EventSource` event this bond reads. A server-sent event
 * carries its `data:` payload as a string; a lifecycle event (`open`, a
 * connection `error`) carries no `data` at all — that is how the two are told
 * apart when the server sends an event that happens to be named `error`.
 */
export interface SseMessageEvent {
  /** The raw `data:` payload — a string for server-sent events, absent on lifecycle events. */
  readonly data?: unknown
  /** The stream's last seen `id:` value (`''` when the server never sent one). */
  readonly lastEventId?: string
}

/**
 * A listener registered on an {@link SseEventSource}.
 *
 * @param event - The dispatched event.
 */
export type SseEventListener = (event: SseMessageEvent) => void

/**
 * The part of the `EventSource` instance API this bond uses. The browser's
 * native `EventSource` satisfies it, as do spec-following polyfills.
 */
export interface SseEventSource {
  /**
   * Registers a listener for a named server-sent event (or for `error`).
   *
   * @param type - The event name.
   * @param listener - The listener to call.
   */
  addEventListener(type: string, listener: SseEventListener): void

  /**
   * Removes a listener registered with `addEventListener`.
   *
   * @param type - The event name.
   * @param listener - The listener to remove.
   */
  removeEventListener(type: string, listener: SseEventListener): void

  /** Closes the stream. The bond closes it itself before every reconnect. */
  close(): void
}

/**
 * An `EventSource` constructor: the browser's own, or a polyfill for a
 * runtime that has none (React Native, Node).
 *
 * @param url - The stream URL, handshake query params included.
 * @param init - `withCredentials` sends cookies to another origin.
 */
export type SseEventSourceConstructor = new (
  url: string,
  init?: { withCredentials?: boolean },
) => SseEventSource

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * The client-to-server request a failed POST was carrying: a room join, a
 * room leave, or an app event (`send()` / `sendTo()`).
 */
export type SseRequestOperation = 'join' | 'leave' | 'send'

/**
 * How a client-to-server POST failed: the server answered with a non-2xx
 * status (`status` + `rawBody`), or the request never completed (`cause`,
 * plus `timedOutAfter` when this bond's own timeout aborted it).
 */
export interface SseRequestFailure {
  /** HTTP status of the response, when the server answered. */
  status?: number
  /** Raw response text, when the server answered. */
  rawBody?: string
  /** What `fetch` threw, when the request never completed. */
  cause?: unknown
  /** The timeout that aborted the request, in milliseconds, when it timed out. */
  timedOutAfter?: number
}

/**
 * Handler for failures that have no promise to reject: a `send()` /
 * `sendTo()` / `leaveRoom()` POST that failed, a join POST that failed, or a
 * room the server refused to re-join after a reconnect.
 *
 * @param error - The failure. POST failures are `SseRequestError` instances.
 */
export type SseErrorHandler = (error: Error) => void

// ---------------------------------------------------------------------------
// Provider config
// ---------------------------------------------------------------------------

/**
 * SSE-specific configuration for the realtime provider.
 */
export interface SseConfig {
  /**
   * Path of the SSE endpoint on the server, appended to the URL given to
   * `connect()` (unless that URL already ends with it). Both the event stream
   * (`GET`) and client-to-server messages (`POST`) use it. Defaults to
   * `SSE_DEFAULT_PATH` (`'/sse'`) — the default `path` of
   * `@molecule/api-realtime-sse`. Set both sides to the same value.
   */
  path?: string

  /**
   * Send cookies to an API on ANOTHER origin: opens the stream with
   * `withCredentials: true` and POSTs with `credentials: 'include'`. Same-origin
   * requests always carry cookies. Defaults to `false`.
   */
  withCredentials?: boolean

  /**
   * Whether to buffer events sent while disconnected and deliver them on
   * (re)connection. Defaults to `true`.
   */
  bufferEvents?: boolean

  /**
   * Maximum number of events to buffer while disconnected. Events beyond it
   * are dropped. Defaults to `100`.
   */
  maxBufferSize?: number

  /**
   * Upper bound, in milliseconds, for the reconnect backoff. The delay starts
   * at `ConnectionOptions.reconnectDelay`, doubles after every failed attempt
   * up to this value, and is jittered to between 50% and 100% of that.
   * Defaults to `30000`.
   */
  maxReconnectDelay?: number

  /**
   * Milliseconds before a client-to-server POST is aborted and reported as
   * failed. Defaults to `10000`.
   */
  requestTimeout?: number

  /**
   * The `EventSource` implementation to open streams with. Defaults to the
   * global `EventSource` (every browser has one). Pass a polyfill in a runtime
   * without it — React Native, Node, server-side rendering.
   */
  eventSource?: SseEventSourceConstructor

  /**
   * Called for every failure that has no promise to reject (see
   * {@link SseErrorHandler}), on every connection this provider creates. When
   * neither this nor a connection's `onError()` handler is set, the failure is
   * written with `console.warn` so it is never silent.
   */
  onError?: SseErrorHandler
}

// ---------------------------------------------------------------------------
// Buffered event
// ---------------------------------------------------------------------------

/**
 * An event passed to `send()` / `sendTo()` that has not been POSTed yet —
 * queued while disconnected (when `bufferEvents` is enabled), or waiting its
 * turn behind an earlier POST. The provider delivers the queue in order.
 */
export interface BufferedEvent {
  /** The target room, or `undefined` for broadcast events. */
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
 * Extended connection instance exposing SSE-specific state and internal
 * methods.
 *
 * The provider itself owns the `EventSource` stream — transport, protocol
 * events, reconnect-rejoin, and buffering are all handled internally. The
 * `_`-prefixed methods exist for introspection (tests, devtools) and for
 * simulating transitions without a live server; they are NOT required to wire
 * the connection.
 */
export interface SseConnection extends RealtimeConnection {
  /**
   * The id the server assigned to the current stream (its `connected` event).
   * Every reconnect is a new stream with a NEW id.
   *
   * @returns The current client id, or `undefined` while not connected.
   */
  getClientId(): string | undefined

  /**
   * The `id` of the last event received that carried one. It is sent back as
   * `?lastEventId=` on every reconnect, where the server's `onResume` handler
   * can replay what this client missed.
   *
   * @returns The last event id, or `undefined` when no event has carried one.
   */
  getLastEventId(): string | undefined

  /**
   * Registers a handler for failures that have no promise to reject: a failed
   * `send()` / `sendTo()` / `joinRoom()` / `leaveRoom()` POST, or a room the
   * server refused to re-join after a reconnect.
   *
   * @param handler - The error handler.
   */
  onError(handler: SseErrorHandler): void

  /**
   * Returns the server URL passed to `connect()`.
   *
   * @returns The connection URL string.
   */
  _getUrl(): string

  /**
   * Returns the connection options used to establish this connection.
   *
   * @returns The connection options.
   */
  _getOptions(): ConnectionOptions

  /**
   * Returns the SSE-specific configuration.
   *
   * @returns The provider configuration.
   */
  _getConfig(): SseConfig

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
   * Returns the events passed to `send()` / `sendTo()` that have not been
   * POSTed yet.
   *
   * @returns A copy of the undelivered events, oldest first.
   */
  _getBufferedEvents(): BufferedEvent[]

  /**
   * Routes an event through the same pipeline as a real incoming stream
   * event: reserved `molecule:*` protocol events are consumed internally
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
   * handlers — the same handler the reserved `molecule:presence` event runs.
   *
   * @param roomId - The room whose presence changed.
   * @param presence - The updated presence list.
   */
  _setPresence(roomId: string, presence: PresenceInfo[]): void

  /**
   * Overrides the local connection-state machine and notifies state change
   * handlers. Does NOT touch the underlying stream — the real state is driven
   * by the stream's own lifecycle. Useful for simulating transitions in tests.
   *
   * @param state - The new connection state.
   */
  _setState(state: ConnectionState): void

  /**
   * Simulates a reconnect notification: sets the state to `'connected'` and
   * fires all reconnect handlers. The REAL reconnect path (a new stream's
   * `connected` event after a drop) additionally re-joins all tracked rooms
   * and delivers the buffered events.
   */
  _triggerReconnect(): void

  /**
   * Drains the undelivered events WITHOUT POSTing them — the provider itself
   * delivers them on every (re)connect, so this exists only for callers that
   * want to take over delivery or inspect-and-clear in tests.
   *
   * @returns The array of drained events, oldest first.
   */
  _flushBuffer(): BufferedEvent[]

  /**
   * Marks a room as joined — the same handler the reserved `molecule:joined`
   * event runs: tracks the room and resolves any pending `joinRoom()` promise
   * for it.
   *
   * @param roomId - The room name.
   */
  _confirmJoin(roomId: string): void

  /**
   * Marks a room as left — the same handler the reserved `molecule:left`
   * event runs: untracks the room and clears its local presence.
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

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

/**
 * The provider `createSseProvider()` returns: a `RealtimeClientProvider`
 * whose connections are typed as {@link SseConnection}, so `getClientId()`,
 * `getLastEventId()` and `onError()` are reachable without a cast when the
 * app calls `connect()` on the provider itself.
 */
export interface SseClientProvider extends RealtimeClientProvider {
  /**
   * Opens an event stream to the server.
   *
   * @param url - The API's base URL (`''` or `'/'` = same origin). The
   *   endpoint path (`SseConfig.path`, default `'/sse'`) is appended.
   * @param options - Optional connection configuration.
   * @returns A promise resolving at once to a connection in the `'connecting'` state.
   */
  connect(url: string, options?: ConnectionOptions): Promise<SseConnection>
}
