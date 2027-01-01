/**
 * Realtime core interface for molecule.dev.
 *
 * Defines the standard interface for real-time communication providers
 * (WebSocket, SSE, Socket.io, etc.), including the client-initiated room-join
 * protocol with pluggable authorization.
 *
 * ## Client-initiated room-join protocol
 *
 * Connected clients join rooms **by name** (any string, e.g.
 * `channel:<uuid>`) with the reserved `molecule:join` event
 * (payload `{ room }`). The server replies `molecule:joined` `{ room }` on
 * success or `molecule:join-denied` `{ room, reason? }` on rejection, sends
 * `molecule:leave` acks as `molecule:left` `{ room }`, and emits
 * `molecule:presence` `{ room, presence: [{ clientId }] }` to the room on
 * every join/leave/disconnect. Clients send app messages into a joined room
 * with `molecule:room-send` `{ room, event, data }`, which dispatches to
 * server `onMessage` handlers. Protocol room names live in the same
 * namespace `broadcast(roomId, ...)` uses, so server code pushes to a
 * protocol room by its name. The managed `createRoom()`/`joinRoom()` API
 * (server-driven, `room_N` ids) is unchanged and coexists.
 *
 * Authorization is pluggable via {@link onJoinRequest} guards: no guards allow
 * every join; multiple guards require ALL to return `true` (AND); a guard that
 * throws denies the join (the bond logs the error).
 *
 * @module
 * @example
 * ```typescript
 * import { setProvider, createRoom, broadcast, onMessage, onJoinRequest } from '@molecule/api-realtime'
 *
 * // Bond a provider at startup
 * setProvider(socketioProvider)
 *
 * // Authorize client-initiated joins (REQUIRED for apps with private rooms)
 * onJoinRequest(async ({ clientId, room, auth }) => {
 *   const userId = await verifyToken(auth.token)
 *   return userId !== undefined && (await canAccessRoom(userId, room))
 * })
 *
 * // Push to a client-joined room by NAME
 * await broadcast('channel:general', 'message', { text: 'Hello!' })
 *
 * // Managed (server-driven) rooms still work unchanged
 * const room = await createRoom('chat')
 * await broadcast(room.id, 'message', { text: 'Hello!' })
 *
 * // Listen for incoming messages (including molecule:room-send dispatches)
 * onMessage((roomId, clientId, event, data) => {
 *   console.log(`${clientId} sent ${event} in ${roomId}:`, data)
 * })
 * ```
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Verify active device and room membership before join:** without `onJoinRequest`, any
 *   connected client can join (and on `ws`, create) any room. Verify handshake `auth.token`
 *   or `headers.cookie`, confirm the backing device/session is still active (reject logged-out
 *   tokens), and verify room existence plus membership before returning `true`.
 * - **Re-establish authorization on reconnect:** each reconnect gets a new `clientId`;
 *   `onJoinRequest` re-runs on every rejoin. Bind `clientId -> userId` server-side on
 *   authorized join (never trust `userId` in `onMessage` payloads), clear it in
 *   `onDisconnection`, and merge room-prefix checks into one guard (multiple guards AND).
 * - **Host server model:** use `@molecule/api-realtime-sse` on serverless/Next.js App Router
 *   hosts; use `-ws` or `-socketio` only on persistent Node servers.
 * - **Exact room and event matching:** `broadcast(room, event, data)` reaches only clients
 *   joined to that exact room listening for that exact event. `molecule:room-send` dispatches
 *   only to server `onMessage` handlers (no automatic relay); reserved `molecule:*` events
 *   never reach `onMessage`.
 * - **Buffering and optional guards:** `onJoinRequest`, `onMessage`, `onConnection`, and
 *   `onResume` buffer before `setProvider()` and flush when bonded; providers without
 *   client-initiated joins omit `onJoinRequest` and log unenforceable guards.
 *
 * @e2e
 * Integration checklist (drive the real UI against the live preview with no mocks, adapt
 * each item to this app's actual screens/flows, and check every box off one by one;
 * a box you cannot check is an integration bug to fix, not a skip):
 * - [ ] With the app open in two sessions, an action in one appears in the other without a
 *   manual reload.
 * - [ ] Updates reach only sessions in the same room/scope; sessions in other rooms receive
 *   nothing.
 * - [ ] Private rooms enforce `onJoinRequest` (active device + membership): unauthorized
 *   joins are denied and receive no data.
 * - [ ] Presence updates when participants join and leave.
 * - [ ] After a dropped connection, the client reconnects, re-authorizes, and resumes live
 *   updates.
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './realtime.js'
export * from './types.js'
