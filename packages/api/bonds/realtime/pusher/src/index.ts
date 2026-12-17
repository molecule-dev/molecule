/**
 * Pusher Channels realtime provider for molecule.dev.
 *
 * Implements {@link RealtimeProvider} on Pusher's HTTP API with the runtime's
 * `fetch` and `node:crypto`: no Pusher SDK and no socket server. Browsers
 * connect to Pusher themselves (with `pusher-js`); this package publishes
 * events, signs the channel subscriptions and user sign-ins Pusher asks the
 * app's server about, and takes in Pusher's webhooks.
 *
 * - **A client is its Pusher `socket_id`.** Each client subscribes to its own
 *   channel `clientChannelName(socketId)` (`private-client-<socket_id>`);
 *   `sendTo()` and managed-room broadcasts publish there, and authorizing it
 *   runs the `onConnection` handlers.
 * - **A room joined by name is a Pusher channel:** `roomChannelName(room)`
 *   (`channel:general` → `private-room-channel=3Ageneral`). Subscribing calls
 *   `POST /pusher/auth`, where every `onJoinRequest` guard must allow the
 *   join. **With no guard registered every room subscription is signed**:
 *   apps with private rooms MUST register `onJoinRequest`.
 * - **Managed rooms** (`createRoom()` / `joinRoom()`, ids `room_N`) are member
 *   lists in this process: `broadcast(room.id, …)` publishes to each member's
 *   own channel, so the client needs to do nothing to join or leave.
 * - **`onMessage` and `onDisconnection` fire only from webhooks.** Point a
 *   Pusher webhook at `POST /pusher/webhook` with the "Channel existence" and
 *   "Client events" types on. A client event `client-<name>` on a room channel
 *   reaches `onMessage` as `<name>`; a vacated client channel reaches
 *   `onDisconnection`.
 *
 * @see https://pusher.com/docs/channels/library_auth_reference/rest-api/
 *
 * @example
 * ```typescript
 * import http from 'node:http'
 *
 * import { setProvider } from '@molecule/api-realtime'
 * import { createProvider } from '@molecule/api-realtime-pusher'
 *
 * // PUSHER_APP_ID, PUSHER_KEY, PUSHER_SECRET (and PUSHER_CLUSTER) are read on each call.
 * const pusher = createProvider({
 *   // Resolve the signed-in user behind an auth request; undefined = anonymous.
 *   getUserId: ({ auth }) => (typeof auth.userId === 'string' ? auth.userId : undefined),
 * })
 * setProvider(pusher)
 *
 * // Decide who may subscribe to which room. Runs on every room subscription.
 * pusher.onJoinRequest(({ room }) => room === 'lobby')
 *
 * // Serve POST /pusher/auth, /pusher/user-auth and /pusher/webhook on the API's server.
 * const server = http.createServer((_req, res) => res.end())
 * pusher.attachHttpServer(server)
 * server.listen(3000)
 *
 * // Everyone subscribed to "private-room-lobby" receives this.
 * await pusher.broadcast('lobby', 'message', { text: 'Hello!' })
 * ```
 *
 * @remarks
 * - **Configuration is lazy and env-driven.** `PUSHER_APP_ID`, `PUSHER_KEY` and
 *   `PUSHER_SECRET` (plus the optional `PUSHER_CLUSTER`, default `mt1`, and
 *   `PUSHER_BASE_URL` for a Pusher-compatible server) are read on EACH call,
 *   never at import time. A missing one makes the call throw a tagged
 *   config-missing error (clean 503 / `config.notConfigured`) naming the key.
 *   The secret never leaves the server.
 * - **The client must use the SAME channel names.** In `pusher-js`, subscribe
 *   to `private-client-${pusher.connection.socket_id}` once connected, and to
 *   `private-room-<encoded room>` to join a room. Each UTF-8 byte of a room
 *   name outside `A-Z a-z 0-9 _ - @ , . ;` is written as `=` plus two
 *   uppercase hex digits. The default endpoints (`/pusher/auth`,
 *   `/pusher/user-auth`) are the ones `pusher-js` calls when none is set.
 * - **`channelType: 'presence'`** makes rooms presence channels: Pusher then
 *   tracks members (one per client, `user_id` = socket id), `getPresence()`
 *   asks Pusher for them, and a room holds at most 100 members. With the
 *   default `'private'`, `getPresence()` of a room joined by name throws.
 *   A subscription to the other channel type is refused.
 * - **`disconnectUser()` needs `getUserId`.** Pusher only terminates
 *   connections that signed in (`pusher.signin()` → `POST /pusher/user-auth`),
 *   and that endpoint answers 403 until `getUserId` resolves a user. The
 *   `reason` argument is not sent: Pusher has no field for it.
 * - **Webhooks are verified before anything runs.** The `X-Pusher-Key` must be
 *   this app's key and `X-Pusher-Signature` must match the raw body
 *   (constant-time compare); a webhook older than `webhookMaxAgeMs` (10
 *   minutes by default) is refused as a replay. Mount the endpoints with
 *   `attachHttpServer()` (or pass the untouched body to `handleWebhook()`):
 *   a body parser that re-serializes JSON breaks the signature.
 * - **Managed rooms and the client → user map live in this process.** With
 *   more than one API instance, join rooms by name (guards + channel
 *   subscription) instead, which needs no shared state.
 * - **API errors surface as `PusherApiError`** carrying `status`, `code` and
 *   the raw `body`. They are deliberately NOT tagged with `statusCode` /
 *   `errorKey`, so the API middleware returns its generic 500 instead of
 *   echoing Pusher's status to the caller. Every failed call is reported
 *   through `trackBondFailure`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './channels.js'
export * from './errors.js'
export * from './http.js'
export * from './provider.js'
export * from './secrets.js'
export * from './signing.js'
export * from './transport.js'
export * from './types.js'
export * from './webhook.js'
