/**
 * Ably realtime provider for molecule.dev.
 *
 * Implements {@link RealtimeProvider} on Ably's REST API with the runtime's
 * `fetch`: no Ably SDK and no socket server, so it also fits serverless
 * hosts. Browsers connect to Ably themselves (with Ably's client SDK); this
 * package publishes, signs the tokens that decide what each client may
 * subscribe to, reads presence and history, and takes in Ably's webhooks.
 *
 * - **A room is the Ably channel of the same name, and a room's `id` IS its
 *   name.** `broadcast('chat:42', 'message', data)` publishes the Ably message
 *   named `message` on channel `chat:42`. It does not throw for a room nobody
 *   is in: Ably delivers to whoever is subscribed.
 * - **`sendTo(clientId, …)` publishes on `molecule:client:<clientId>`.** The
 *   client receives it only if it subscribes to that channel; every token
 *   this package issues lets its client do so.
 * - **Clients need a token from your API.** Add a route that returns
 *   `await ably.createTokenRequest({ clientId, rooms })` as JSON and point the
 *   Ably client SDK's `authUrl` at it. Take `clientId` from the session, never
 *   from the request. The token covers the client's own channel, every room
 *   the server added the client to with `joinRoom()`, and each room in `rooms`
 *   that every `onJoinRequest` guard allows. **With no guard registered every
 *   requested room is granted**: apps with private rooms MUST register
 *   `onJoinRequest`.
 * - **`onMessage`, `onConnection` and `onDisconnection` fire only from
 *   `handleWebhook()`.** Ably does not call the server unless the Ably app has
 *   a webhook rule pointing at a route that passes the request to
 *   `handleWebhook()`. Without that route these handlers never run.
 *
 * @see https://ably.com/docs/api/rest-api
 *
 * @example
 * ```typescript
 * import { broadcast, onJoinRequest, setProvider } from '@molecule/api-realtime'
 * import { createProvider } from '@molecule/api-realtime-ably'
 *
 * // Bond Ably as the realtime provider (ABLY_API_KEY is read on each call).
 * const ably = createProvider()
 * setProvider(ably)
 *
 * // Decide who may join which room. Runs when a token is issued.
 * onJoinRequest(({ room, auth }) => room === 'lobby' || room === `user:${String(auth.userId)}`)
 *
 * // In the route the browser's Ably SDK calls (`authUrl`): sign a token
 * // request for the signed-in user and return it as JSON.
 * const userId = 'user-42'
 * const tokenRequest = await ably.createTokenRequest({
 *   clientId: userId,
 *   rooms: ['lobby', `user:${userId}`],
 *   auth: { userId },
 * })
 * console.log(JSON.stringify(tokenRequest))
 *
 * // Push an event to everyone subscribed to the Ably channel "lobby".
 * await broadcast('lobby', 'message', { text: 'Hello!' })
 *
 * // Push an event to one client (the Ably channel "molecule:client:user-42").
 * await ably.sendTo(userId, 'notice', { text: 'Only for you' })
 * ```
 *
 * @remarks
 * - **Configuration is lazy and env-driven.** `ABLY_API_KEY` (and the optional
 *   `ABLY_BASE_URL`, default `https://rest.ably.io`) are read on EACH call,
 *   never at import time, so a key resolved into `process.env` after import is
 *   honored. With no key, a call throws a tagged config-missing error (clean
 *   503 / `config.notConfigured`) naming `ABLY_API_KEY`. The key never leaves
 *   the server: browsers only ever get tokens.
 * - **A token cannot be changed once issued.** A client added with
 *   `joinRoom()` after it got its token must fetch a new one (Ably SDK:
 *   `auth.authorize()`) before it can subscribe. `leaveRoom()` only keeps the
 *   room out of FUTURE tokens: the current token works until it expires
 *   (`tokenTtlMs`, one hour by default).
 * - **`disconnect(clientId)` and `disconnectUser(userId)` revoke tokens**, which
 *   closes the client's connections. This needs "Revocable tokens" switched on
 *   for the API key in the Ably dashboard; without it Ably refuses and the call
 *   throws `AblyApiError`. `disconnectUser` revokes the client ID equal to the
 *   user's ID plus the client IDs linked with `associateUser` (or the `userId`
 *   token option) in this process, so issue tokens with the user's ID as
 *   `clientId`. The `reason` argument is not sent: Ably has no field for it.
 * - **In a room, a token allows `subscribe` and `presence` only.** Clients
 *   cannot publish to a room. Adding `publish` to `roomCapability` lets them,
 *   and Ably then relays their messages straight to every subscriber without
 *   asking the server.
 * - **Room names in tokens are checked.** A name with a `*` segment (an Ably
 *   wildcard: `chat:*` would match every `chat:` channel), one starting with
 *   `[` or `:`, and one under `molecule:client:` are never granted;
 *   `createRoom()` and `joinRoom()` throw for them.
 * - **The `joinRoom()` list lives in this process's memory.** With more than
 *   one API instance, grant rooms through `rooms` + `onJoinRequest` instead,
 *   which needs no shared state. `getRooms()` returns that list;
 *   `getPresence()` asks Ably who entered presence on the channel (Ably SDK:
 *   `channel.presence.enter()`), one entry per client ID.
 * - **Webhook setup.** In the Ably dashboard add a Webhook integration for the
 *   Message and Presence sources with Enveloped ON and "Sign with key" set to
 *   the same API key, pointed at a route that calls `handleWebhook({ rawBody,
 *   headers })` and answers 401/400 when `accepted` is `false`. `rawBody` must
 *   be the bytes as received (a parsed-then-serialized body fails the
 *   signature), and unsigned requests are refused. Messages a client published
 *   reach `onMessage`; messages with no client ID (everything the server
 *   publishes, this package's `broadcast()` included) and names starting with
 *   `molecule:` are skipped. A presence `enter` calls `onConnection` with
 *   `{ room, connectionId, data }`, once per room entered; a `leave` calls
 *   `onDisconnection`.
 * - **Payloads.** Strings, objects and arrays are sent as they are. A number,
 *   boolean or `Date` is sent as JSON text with `encoding: 'json'`, which
 *   Ably's SDKs parse back. `options.id` becomes the Ably message ID: Ably
 *   drops a second message with the same ID on the same channel.
 * - **`getHistory()` depends on the channel's rules.** Ably only guarantees
 *   stored messages for channels with persistence enabled.
 * - **`onResume` is not implemented.** Ably's client SDK resumes a dropped
 *   connection and replays what it missed.
 * - **Token requests are time-bound.** Ably rejects one whose timestamp is
 *   more than two minutes from its own clock, so keep the server clock synced.
 * - **API errors surface as `AblyApiError`** carrying `status` (HTTP), `code`
 *   (Ably's numeric error code, e.g. `40160` for a missing capability) and
 *   `body`. They are deliberately NOT tagged with `statusCode` / `errorKey`, so
 *   the API middleware returns its generic 500 instead of echoing Ably's
 *   status to the caller.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './encoding.js'
export * from './provider.js'
export * from './secrets.js'
export * from './token.js'
export * from './transport.js'
export * from './types.js'
export * from './webhook.js'
