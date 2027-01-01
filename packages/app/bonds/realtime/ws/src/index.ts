/**
 * Browser WebSocket realtime client provider for molecule.dev.
 *
 * Implements `RealtimeClientProvider` from `@molecule/app-realtime` on the
 * standard `WebSocket`, with no dependency outside molecule: rooms, presence,
 * automatic reconnect with exponential backoff and jitter, queuing of events
 * sent while the connection is down, a heartbeat, and a clean disconnect. The
 * matching server bond is `@molecule/api-realtime-ws`.
 *
 * @example
 * ```typescript
 * import { connect, setProvider } from '@molecule/app-realtime'
 * import { createWsProvider } from '@molecule/app-realtime-ws'
 *
 * setProvider(createWsProvider({ baseUrl: 'https://api.example.com' }))
 * const connection = await connect('/', { auth: { token: 'short-lived-token' } })
 *
 * connection.onReconnect(() => { console.log('reconnected; refetch missed state') })
 * await connection.joinRoom('channel:general')
 * connection.on('message:created', (data) => console.log(data))
 * connection.sendTo('channel:general', 'message:created', { body: 'hi' })
 *
 * await connection.leaveRoom('channel:general')
 * connection.disconnect()
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Re-establish authorization on reconnect:** each reconnect opens a new socket (new
 *   server `clientId`), re-sends `molecule:join` so server `onJoinRequest` re-verifies active
 *   device and room membership, and fires `onReconnect` (refetch missed state; outage events
 *   are not replayed). If the server replies `molecule:join-denied`, the room is removed from
 *   the rejoin set so denied rooms do not loop. If auth tokens rotate/expire, close and open
 *   a fresh `connect()` with the refreshed token.
 * - **Handshake auth and dev proxy:** `auth` travels in URL query params (use a short-lived
 *   token, never a long-lived secret; cookie sessions attach `headers.cookie` automatically
 *   same-origin). In dev, set `baseUrl` to the API origin or add a Vite `ws: true` proxy for
 *   `path` (default `'/realtime'`).
 * - **Room sends, buffering, and presence:** `send()` / `sendTo()` go only to server
 *   `onMessage` handlers (never auto-relay), queue up to `maxBufferSize` (default `100`)
 *   until joins confirm (`sendHoldTimeout`), and `onPresenceChange(presence, roomId)` fires
 *   for every joined room so listeners must branch on `roomId`.
 * - **Heartbeat, frames, and terminal disconnect:** `molecule:ping` runs every
 *   `heartbeatInterval` (25s), frames are JSON text only (bounded by server `maxPayload`),
 *   and `disconnect()` is terminal (rejects pending joins and clears handlers).
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
