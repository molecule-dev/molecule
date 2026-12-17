/**
 * Browser WebSocket realtime client provider for molecule.dev.
 *
 * Implements `RealtimeClientProvider` from `@molecule/app-realtime` on the
 * standard `WebSocket`, with no dependency outside molecule: rooms, presence,
 * automatic reconnect with exponential backoff and jitter, queuing of events
 * sent while the connection is down, a heartbeat, and a clean disconnect. The
 * matching server bond is `@molecule/api-realtime-ws`, which attaches a `ws`
 * server to the API's HTTP server so client and server share one port.
 *
 * Wire format: every frame is one JSON text message. The client sends
 * `{ event, data, room? }` and receives `{ event, data }`. Reserved
 * `molecule:*` events (`molecule:join` / `molecule:leave` and their
 * `molecule:joined` / `molecule:left` / `molecule:join-denied` answers,
 * `molecule:presence`, `molecule:ping` / `molecule:pong`) are handled
 * internally and never dispatched to app-level `on()` handlers. Rooms are
 * keyed by name (arbitrary string, e.g. `'channel:<uuid>'`).
 *
 * URL convention: `connect('')` or `connect('/')` connects to the configured
 * `path` (default `'/realtime'`) on the configured `baseUrl` (default: the
 * page's own origin); another relative URL resolves against the same base; an
 * absolute `ws://`, `wss://`, `http://` or `https://` URL connects directly
 * to that server (`https` as `wss`).
 *
 * @example
 * ```typescript
 * import { connect, setProvider } from '@molecule/app-realtime'
 * import { createWsProvider } from '@molecule/app-realtime-ws'
 *
 * // The API's origin. Leave `baseUrl` out when the page and the API share one.
 * setProvider(createWsProvider({ baseUrl: 'https://api.example.com' }))
 *
 * // connect() resolves immediately (state 'connecting') — never blocks the UI.
 * const connection = await connect('/', { auth: { token: 'a-short-lived-token' } })
 *
 * connection.onStateChange((state) => {
 *   console.log('realtime is', state)
 * })
 * // A dropped connection reconnects and re-joins its rooms by itself;
 * // refetch here whatever may have changed in the meantime.
 * connection.onReconnect(() => {
 *   console.log('reconnected')
 * })
 *
 * // Resolves when the server confirms; rejects with the reason if denied.
 * await connection.joinRoom('channel:general')
 *
 * const onMessage = (data: unknown): void => {
 *   console.log('new message', data)
 * }
 * connection.on('message:created', onMessage)
 * connection.onPresenceChange((presence, roomId) => {
 *   console.log(roomId, 'has', presence.length, 'members')
 * })
 *
 * // Handed to the API's onMessage handlers, which decide what to broadcast.
 * connection.sendTo('channel:general', 'message:created', { body: 'hi' })
 *
 * // When the screen goes away:
 * connection.off('message:created', onMessage)
 * await connection.leaveRoom('channel:general')
 * connection.disconnect()
 * ```
 *
 * @remarks
 * - **In dev, a same-origin URL reaches the dev server, not the API.** A
 *   WebSocket is only forwarded where the dev server proxies WebSocket
 *   upgrades, and `@molecule/app-vite-config-default` does that for
 *   `/socket.io` alone. Either set `baseUrl` to the API's own origin
 *   (`createWsProvider({ baseUrl: 'http://localhost:4000' })`), or add a
 *   proxy entry for this bond's path to the app's Vite config:
 *   `'/realtime': { target: 'http://localhost:4000', ws: true }`. Without
 *   one, the connection never opens and ends `'disconnected'` once the
 *   retries are used up.
 * - **`auth` travels in the URL's query string** (`?token=…`). A browser
 *   WebSocket cannot send headers or a handshake payload, and that query is
 *   where `@molecule/api-realtime-ws` reads the `auth` it hands to join
 *   guards. URLs end up in server and proxy logs, so send a short-lived token
 *   there, never a password or a long-lived secret. A cookie session needs no
 *   `auth` at all: the browser attaches the cookie to a same-site upgrade
 *   request and join guards read it from `headers.cookie`. String values are
 *   sent as they are, numbers and booleans as text, objects as JSON.
 * - **A sent event goes to the API, not to the other clients.** The server
 *   hands `send()` / `sendTo()` events to its `onMessage` handlers and relays
 *   nothing by itself; the handler validates the event and calls
 *   `broadcast(room, event, data)`. `sendTo(room, …)` is only accepted for a
 *   room this client has joined, and `send()` reaches the handlers once per
 *   joined room — from a client in no room, both are silently dropped.
 * - `joinRoom()` promises are deferred while disconnected: the join is sent
 *   on (re)connect and the promise stays pending until the server confirms
 *   with `molecule:joined` (or rejects it via `molecule:join-denied`). Don't
 *   `await` a join as a startup gate if the server may be unreachable.
 * - Events sent while the connection cannot deliver them are queued (default
 *   100 max) and sent in order on (re)connect, after the server has confirmed
 *   the re-joined rooms (it drops an event for a room it has not finished
 *   joining; the wait is capped by `sendHoldTimeout`). Beyond the cap (or
 *   with `bufferEvents: false`) they are silently dropped.
 * - **Nothing broadcast during an outage is replayed.** After a drop the
 *   provider reconnects (delays of 1s, 2s, 4s… up to 30s, each shortened by a
 *   random share), re-joins every room and fires `onReconnect` — refetch
 *   there. After `maxRetries` failed attempts in a row (default 10) the
 *   connection stays `'disconnected'` for good: pending joins reject, queued
 *   events are dropped, and a new `connect()` is needed. Pass
 *   `maxRetries: Infinity` to keep trying.
 * - The heartbeat sends a `molecule:ping` frame every 25s, which keeps
 *   proxies from closing an idle connection. Detecting a dead connection
 *   needs a server that answers with `molecule:pong`: once it has answered
 *   one ping, a ping that draws no frame back within `heartbeatTimeout`
 *   reconnects. Against a server that never answers, a dead connection is
 *   noticed only when the runtime itself closes the socket.
 * - Frames are JSON text only (binary frames are ignored), and one larger
 *   than the server's `maxPayload` (1 MiB by default) makes the server close
 *   the connection. A payload that cannot be serialized as JSON makes
 *   `send()` / `sendTo()` throw.
 * - `disconnect()` is terminal for the connection object: it closes the
 *   socket, rejects pending joins and clears every handler. A `joinRoom()` on
 *   a closed connection rejects at once. Create a new connection via the
 *   provider to reconnect.
 * - `onPresenceChange(handler)` registers ONE handler that fires for EVERY
 *   joined room's presence update, so `handler`'s second argument (`roomId`)
 *   is which room the update is FOR — a consumer joined to more than one
 *   room must branch on it (e.g. `if (roomId === activeRoomId) render(...)`)
 *   instead of assuming the update is always for "the" room. The server
 *   lists members by `clientId` only and never tells a client its own id.
 * - Needs a global `WebSocket` (browsers, React Native, Node 22+). Anywhere
 *   else pass one as `webSocketImpl`. With no page origin (SSR, React
 *   Native) a relative URL cannot be resolved: set `baseUrl` or pass an
 *   absolute URL.
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
