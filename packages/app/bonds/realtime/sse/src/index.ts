/**
 * Server-Sent Events (SSE) realtime client provider for molecule.dev.
 *
 * A zero-dependency transport implementing `RealtimeClientProvider` from
 * `@molecule/app-realtime` on the browser's own `EventSource` (server → client
 * stream) and `fetch` (client → server POSTs): rooms, presence, event
 * buffering, and reconnect-rejoin. The matching server bond is
 * `@molecule/api-realtime-sse`, which serves both directions on one path
 * (`/sse` by default) of the API's HTTP server.
 *
 * URL convention: the URL given to `connect()` is the API's BASE URL and the
 * endpoint path is appended — `connect('')` or `connect('/')` opens
 * same-origin `/sse`, `connect('https://api.example.com')` opens
 * `https://api.example.com/sse`. A URL that already ends with the path is
 * used as it is. Set a different path on BOTH sides:
 * `createSseProvider({ path })` here and `createProvider({ path })` on the
 * server.
 *
 * `ConnectionOptions.auth` is sent as query params of the stream URL
 * (`EventSource` cannot send headers) and reaches the server's join guards as
 * `auth`. `auth.token` is also repeated as `Authorization: Bearer` on every
 * POST, which the server requires.
 *
 * Reserved protocol events (client → server `molecule:join` /
 * `molecule:leave` / `molecule:room-send`, server → client `connected` /
 * `molecule:joined` / `molecule:left` / `molecule:join-denied` /
 * `molecule:presence`) are handled internally and never dispatched to
 * app-level `on()` handlers. Rooms are keyed by name (arbitrary string,
 * e.g. `'channel:<uuid>'`).
 *
 * @example
 * ```typescript
 * import { connect, setProvider } from '@molecule/app-realtime'
 * import { createSseProvider, provider, SseRequestError } from '@molecule/app-realtime-sse'
 *
 * // Bond once at startup. `provider` is the zero-config default.
 * setProvider(provider)
 *
 * // connect() resolves immediately (state 'connecting') — never blocks the UI.
 * const connection = await connect('/', { auth: { token: 'my-session-token' } })
 *
 * // Resolves when the server confirms on the stream; rejects with the reason if denied.
 * await connection.joinRoom('channel:general')
 *
 * connection.on('message:created', (data) => {
 *   console.log('new message', data)
 * })
 * connection.onReconnect(() => {
 *   console.log('back online: refetch what changed while disconnected')
 * })
 *
 * // POSTed to the server, where onMessage handlers receive it.
 * connection.sendTo('channel:general', 'message:created', { body: 'hi' })
 *
 * // Or with custom configuration: a cookie session on another origin, the
 * // stream mounted under /api, and failed sends reported to the app.
 * setProvider(
 *   createSseProvider({
 *     path: '/api/sse',
 *     withCredentials: true,
 *     onError: (error) => {
 *       if (error instanceof SseRequestError) console.warn(error.operation, error.status)
 *     },
 *   }),
 * )
 * ```
 *
 * @remarks
 * - **Vite dev servers do not proxy `/sse`.** `@molecule/app-vite-config-default`
 *   proxies `/api`, `/health` and `/socket.io` to the API, so a same-origin
 *   `connect('/')` reaches the dev server, not the API. Mount the stream under
 *   `/api` on both sides (`path: '/api/sse'`), or connect to the API's own URL.
 * - **`auth` is visible in the stream URL**, which servers and proxies log.
 *   Prefer the httpOnly session cookie (sent on same-origin requests; set
 *   `withCredentials: true` for an API on another origin) or a short-lived
 *   token. `auth` keys `room`, `rooms` and `lastEventId` are reserved by the
 *   server and make `connect()` reject.
 * - **`sendTo()` and `send()` reach the server's `onMessage` handlers only** —
 *   the server does not relay them to the room. Other clients see an event
 *   when a server handler calls `broadcast(room, event, data)`.
 * - `sendTo(room, ...)` is rejected by the server (403) unless THIS client's
 *   `joinRoom(room)` has been confirmed. `send()` and `sendTo()` return
 *   nothing, so a failed POST is reported to `onError` (`SseConfig.onError` or
 *   `SseConnection.onError()`), or with `console.warn` when no handler is set.
 * - Sends are HTTP POSTs delivered one at a time, in the order they were
 *   made. That is right for chat-rate traffic; for many messages per second
 *   use a websocket bond (`@molecule/app-realtime-socketio`).
 * - `joinRoom()` promises are deferred while disconnected: the join is sent
 *   on (re)connect and the promise stays pending until the server confirms
 *   with `molecule:joined` (or rejects it via `molecule:join-denied`). Don't
 *   `await` a join as a startup gate if the server may be unreachable.
 * - **Every reconnect is a new stream with a new client id.** The provider
 *   re-joins every room and then fires `onReconnect`; events broadcast while
 *   the stream was down are NOT replayed unless the server sends event ids
 *   (`broadcast(room, event, data, { id })`) and registers an `onResume`
 *   handler — the last id received is sent back as `?lastEventId=`. Without
 *   that, refetch in `onReconnect`.
 * - Reconnects back off exponentially from `reconnectDelay` (default 1000 ms)
 *   up to `maxReconnectDelay` (default 30000 ms), with jitter. After
 *   `maxRetries` (default 10) failed attempts in a row the connection is
 *   `'disconnected'` for good and pending joins reject.
 * - Events sent while disconnected are buffered (default 100 max) and
 *   delivered in order on (re)connect; beyond the cap (or with
 *   `bufferEvents: false`) they are dropped.
 * - An open stream holds one of the browser's six HTTP/1.1 connections per
 *   origin, in every tab. Open ONE connection per app and share it; serve the
 *   API over HTTP/2 where many tabs are expected.
 * - `EventSource` exists in every browser but not in React Native, Node or
 *   server-side rendering: pass one with `createSseProvider({ eventSource })`,
 *   or `connect()` rejects naming the fix.
 * - `disconnect()` is terminal for the connection object: it closes the
 *   stream, cancels the reconnect timer and rejects pending joins. Create a
 *   new connection via the provider to reconnect.
 * - `onPresenceChange(handler)` registers ONE handler that fires for EVERY
 *   joined room's presence update, so `handler`'s second argument (`roomId`)
 *   is which room the update is FOR — a consumer joined to more than one
 *   room must branch on it (e.g. `if (roomId === activeRoomId) render(...)`)
 *   instead of assuming the update is always for "the" room.
 *
 * @module
 */

export * from './errors.js'
export * from './provider.js'
export * from './types.js'
