/**
 * SSE (Server-Sent Events) implementation of the molecule RealtimeProvider interface.
 *
 * Uses native Node.js HTTP to provide a unidirectional event stream from server
 * to client, combined with HTTP POST for client-to-server messages.
 *
 * Clients connect via `GET {path}` and receive a `clientId` in the `connected`
 * event. They send messages via `POST {path}` with JSON body
 * `{ clientId, event, data, room? }`.
 *
 * Implements the client-initiated room-join protocol adapted to SSE's
 * transport shape:
 *
 * - **Join at subscribe:** `GET {path}?room=a&room=b` (repeatable; each value
 *   may also be comma-separated, and `rooms=` is accepted as an alias)
 *   requests protocol-room joins as part of establishing the stream. Each
 *   room is answered on the stream with a `molecule:joined` or
 *   `molecule:join-denied` event after the `connected` event.
 * - **Join/leave after subscribe:** `POST {path}` with
 *   `{ clientId, event: 'molecule:join' | 'molecule:leave', data: { room } }`.
 *   Verdicts/acks (`molecule:joined`, `molecule:join-denied`,
 *   `molecule:left`) are delivered on the client's SSE stream, matching the
 *   protocol's event-based contract; the POST response is `202 { ok: true }`
 *   (accepted for processing).
 * - **Room sends:** `POST {path}` with
 *   `{ clientId, event: 'molecule:room-send', data: { room, event, data } }`
 *   dispatches to `onMessage` handlers when the client has protocol-joined
 *   the room; otherwise the POST is rejected with `403` (SSE's
 *   request/response channel makes the protocol violation explicit rather
 *   than silently ignored).
 * - `molecule:presence` events are sent to every room member's stream on
 *   join/leave/disconnect.
 *
 * Joins are authorized by the guards registered via `onJoinRequest` (no
 * guards → allow; ALL must return true; a throwing guard denies).
 *
 * @module
 * @remarks
 * - **Handshake auth = subscribe query params (+ Authorization header).** The
 *   guard's `auth` payload contains every query param of the `GET {path}`
 *   subscribe request EXCEPT `room`/`rooms` (e.g. `?token=abc` →
 *   `{ token: 'abc' }`), plus the `Authorization` header (as
 *   `auth.authorization`) when present. Auth is captured once at subscribe
 *   time and reused for later POSTed joins — a POST cannot supply different
 *   credentials.
 * - Without a registered join guard ANY connected client may join ANY room —
 *   register `onJoinRequest` in apps with private rooms.
 * - `broadcast(roomId, …)` resolves managed rooms (by `room_N` id) first,
 *   then protocol rooms (by name); a room existing in neither throws — a
 *   protocol room ceases to exist when its last member disconnects/leaves.
 * - `molecule:room-send` dispatches to `onMessage` handlers only; there is no
 *   automatic relay to the room.
 * - The managed `createRoom()`/`joinRoom()` API (`room_N` ids) is unchanged
 *   and coexists with protocol rooms; `getRooms()` returns both.
 * - **Creating a provider NEVER binds a port as a side effect unless told
 *   to.** `createProvider()` with no `port`, no `httpServer`, and no
 *   `deferAttach` does NOT bind anything — it behaves exactly like
 *   `deferAttach: true` (waits for `attachHttpServer(server)`), logging an
 *   info line naming the bond so the omission is visible instead of silent.
 *   An **explicit** `port` (`createProvider({ port })`) or an explicit
 *   `httpServer` (`createProvider({ httpServer })`) is a real instruction and
 *   binds immediately, same as before — this is a genuine, working mode for a
 *   standalone realtime service, it just no longer happens by accident. In a
 *   real deployment prefer `createProvider({ deferAttach: true })` +
 *   `provider.attachHttpServer(server)` once the API's HTTP server exists, so
 *   SSE shares the API's port instead of a standalone one a container/proxy
 *   may not expose (mirrors the `-socketio` and `-ws` bonds'
 *   `deferAttach`/`attachHttpServer` contract). A standalone bind failure
 *   (e.g. the resolved port already in use) is logged via the bonded logger
 *   naming this bond and the port, instead of crashing the process with an
 *   unattributed `EADDRINUSE`.
 * - **`corsOrigin` defaults to `'*'` outside production**, but in production
 *   defaults to `APP_ORIGIN`/`SITE_ORIGIN` (same env vars the CORS middleware
 *   bond reads) when set, falling back to `'*'` with a logged warning only
 *   when neither is configured — see {@link SseRealtimeConfig.corsOrigin}.
 */

import { randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http'
import { createServer } from 'node:http'

import * as apiBond from '@molecule/api-bond'
import type {
  ConnectionHandler,
  DisconnectionHandler,
  JoinGuard,
  JoinRequest,
  MessageHandler,
  PresenceInfo,
  RealtimeBus,
  RealtimeBusMessage,
  RealtimeEvent,
  RealtimeSendOptions,
  ResumeHandler,
  Room,
  RoomOptions,
} from '@molecule/api-realtime'

import type { SseRealtimeConfig, SseRealtimeProvider, SseRouteHandlerOptions } from './types.js'

const logger = apiBond.getLogger()
const getBondedRealtimeBus = (): RealtimeBus | undefined =>
  typeof apiBond.get === 'function' ? apiBond.get<RealtimeBus>('realtime:bus') : undefined
const getBondedRealtimeProvider = (): Partial<SseRealtimeProvider> | undefined =>
  typeof apiBond.get === 'function'
    ? apiBond.get<Partial<SseRealtimeProvider>>('realtime')
    : undefined
const MAX_BODY_BYTES = 1_048_576
const MAX_STREAM_BUFFER_BYTES = 1_048_576

/**
 * Internal room state.
 */
interface RoomState {
  /** The molecule Room representation. */
  room: Room

  /** Room creation options. */
  options: RoomOptions

  /** Per-client presence metadata. */
  presence: Map<string, PresenceInfo>
}

/**
 * Internal client state tracking an SSE connection.
 */
interface ClientState {
  /** The client's unique identifier. */
  clientId: string

  /** The HTTP response used to push SSE events. */
  response: ServerResponse

  /** Handshake auth captured from the subscribe request (query params + Authorization header). */
  auth: Record<string, unknown>

  /**
   * The subscribe request's HTTP headers. Cookie-session apps authenticate
   * joins from `headers.cookie` (the browser attaches the httpOnly session
   * cookie to the same-origin subscribe request).
   */
  headers: Record<string, string | string[] | undefined>

  /** Protocol rooms (joined by name via the join protocol). */
  protocolRooms: Set<string>

  /** Optional authenticated user ID associated with this connection. */
  userId?: string
}

/**
 * Extracts a non-empty `room` string from an untrusted protocol payload.
 *
 * @param payload - The raw `data` payload received from the client.
 * @returns The room name, or `undefined` when the payload is malformed.
 */
function extractRoom(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const { room } = payload as { room?: unknown }
  return typeof room === 'string' && room.length > 0 ? room : undefined
}

/**
 * Creates an SSE-backed {@link RealtimeProvider}.
 *
 * @param config - SSE provider configuration.
 * @returns A fully initialised `RealtimeProvider` backed by Server-Sent Events.
 */
export function createProvider(config: SseRealtimeConfig = {}): SseRealtimeProvider {
  const {
    path = '/sse',
    keepAliveInterval = 30_000,
    headers: customHeaders = {},
    httpServer,
    deferAttach = false,
  } = config

  // Resolve the port a standalone bind would use (mirrors the ws/socketio
  // bonds' resolution order), so multiple flagships COULD run side-by-side
  // without colliding on port 3000 if they opt into a standalone bind:
  //   1. explicit `config.port`
  //   2. `process.env.SSE_PORT`
  //   3. `process.env.PORT + 1000` (matches `npm run dev`'s API port + 1000)
  //   4. fall back to 3000 for back-compat with examples
  // This value is only USED to actually bind when `config.port` is explicit
  // (see the bind-timing decision below) — otherwise it's surfaced in the
  // deferred-mode log line as a suggested value, never bound automatically.
  const envPort = process.env.SSE_PORT && Number(process.env.SSE_PORT)
  const apiPort = process.env.PORT && Number(process.env.PORT)
  const port =
    config.port ??
    (envPort && Number.isFinite(envPort) ? envPort : undefined) ??
    (apiPort && Number.isFinite(apiPort) ? apiPort + 1000 : undefined) ??
    3000

  /**
   * Resolves the default `corsOrigin` when the caller didn't set one
   * explicitly. Outside production `'*'` is a harmless dev convenience.
   * In production, defaults to the app's own origin (`APP_ORIGIN` /
   * `SITE_ORIGIN` — the same env vars `@molecule/api-middleware-cors-express`
   * reads) so the realtime endpoints aren't exposed cross-origin by default;
   * only when NEITHER is configured does it fall back to `'*'`, logging an
   * actionable warning instead of doing so silently.
   *
   * @returns The resolved `Access-Control-Allow-Origin` value.
   */
  const resolveDefaultCorsOrigin = (): string => {
    if (process.env.NODE_ENV === 'production') {
      const appOrigin = process.env.APP_ORIGIN ?? process.env.SITE_ORIGIN
      if (appOrigin) return appOrigin
      logger.warn(
        'Realtime SSE corsOrigin defaulted to "*" in production because neither corsOrigin, ' +
          'APP_ORIGIN, nor SITE_ORIGIN is set — the realtime stream and message endpoints are ' +
          'reachable cross-origin. Set corsOrigin explicitly, or APP_ORIGIN/SITE_ORIGIN, to close this.',
      )
    }
    return '*'
  }

  const corsOrigin = config.corsOrigin ?? resolveDefaultCorsOrigin()

  /** Rooms managed through the provider API. */
  const rooms = new Map<string, RoomState>()

  /** Protocol rooms (client-joined, keyed by NAME): room → clientId → presence. */
  const protocolRooms = new Map<string, Map<string, PresenceInfo>>()

  /** Connected clients indexed by clientId. */
  const clients = new Map<string, ClientState>()

  /** Connected client IDs indexed by authenticated userId. */
  const userClients = new Map<string, Set<string>>()

  /** Unique identifier for this provider instance (prevents bus self-echo). */
  const instanceId = randomUUID()

  /** Set once close() has run — makes shutdown idempotent. */
  let closed = false

  /** Registered event handlers. */
  const messageHandlers: MessageHandler[] = []
  const connectionHandlers: ConnectionHandler[] = []
  const disconnectionHandlers: DisconnectionHandler[] = []
  const resumeHandlers: ResumeHandler[] = config.onResume ? [config.onResume] : []

  /** Registered join guards for the client-initiated join protocol. */
  const joinGuards: JoinGuard[] = []

  /** Keep-alive timers indexed by clientId. */
  const keepAliveTimers = new Map<string, ReturnType<typeof setInterval>>()

  /** Room ID counter. */
  let roomCounter = 0

  /**
   * Associates a connected client with an authenticated user ID.
   *
   * @param client - Connected client state.
   * @param userId - Authenticated user ID.
   */
  function linkClientToUser(client: ClientState, userId: string): void {
    if (client.userId === userId) return
    if (client.userId) unlinkClientFromUser(client)
    client.userId = userId
    let set = userClients.get(userId)
    if (!set) {
      set = new Set()
      userClients.set(userId, set)
    }
    set.add(client.clientId)
  }

  /**
   * Removes a client from its associated user index, if any.
   *
   * @param client - Client state to unlink.
   */
  function unlinkClientFromUser(client: ClientState): void {
    if (!client.userId) return
    const set = userClients.get(client.userId)
    if (set) {
      set.delete(client.clientId)
      if (set.size === 0) userClients.delete(client.userId)
    }
    client.userId = undefined
  }

  /* ------------------------------------------------------------------ */
  /*  SSE helpers                                                        */
  /* ------------------------------------------------------------------ */

  /**
   * Writes an SSE event to a response stream.
   *
   * @param res - Active HTTP response configured for streaming.
   * @param event - SSE event name written to the `event:` field.
   * @param data - Serializable payload written to the `data:` field.
   * @param options - Optional delivery metadata such as SSE `id`.
   */
  function writeSSE(
    res: ServerResponse,
    event: string,
    data: unknown,
    options?: RealtimeSendOptions,
  ): void {
    if (!event || /[\r\n]/.test(event)) throw new Error('Invalid SSE event name')
    let prefix = ''
    if (options?.id !== undefined) {
      if (/[\r\n]/.test(options.id)) throw new Error('Invalid SSE event id')
      prefix = `id: ${options.id}\n`
    }
    writeFrame(res, `${prefix}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }

  /**
   * Write a framed event without retaining an unlimited backlog.
   * @param res - Client response stream.
   * @param frame - Preformatted frame.
   */
  function writeFrame(res: ServerResponse, frame: string): void {
    if (res.writableEnded || res.destroyed) return
    if ((res.writableLength ?? 0) + Buffer.byteLength(frame) > MAX_STREAM_BUFFER_BYTES) {
      res.end()
      return
    }
    res.write(frame)
  }

  /**
   * Read a request body up to the configured byte limit.
   * @param req - Incoming HTTP message.
   * @returns The body text or null if the limit was exceeded.
   */
  function readBody(req: IncomingMessage): Promise<string | null> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let size = 0
      req.on('data', (chunk: Buffer) => {
        if (size > MAX_BODY_BYTES) return
        size += chunk.length
        if (size > MAX_BODY_BYTES) {
          chunks.length = 0
          resolve(null)
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks).toString()))
      req.on('error', reject)
    })
  }

  /**
   * Return the same CORS policy for stream, JSON, and preflight responses.
   * @returns The response headers.
   */
  function corsHeaders(): Record<string, string> {
    return {
      'Access-Control-Allow-Origin': corsOrigin,
      ...(corsOrigin === '*' ? {} : { 'Access-Control-Allow-Credentials': 'true' }),
    }
  }

  /**
   * Compare a request credential with its original subscribe credential.
   * @param expected - The subscribe credential.
   * @param actual - The matching field on the POST.
   * @returns Whether the fields match.
   */
  function sameCredential(expected: string, actual: string): boolean {
    const before = Buffer.from(expected)
    const after = Buffer.from(actual)
    return before.length === after.length && timingSafeEqual(before, after)
  }

  /**
   * Check that a POST belongs to the client that established the stream.
   * @param client - Active subscription.
   * @param req - Incoming POST.
   * @param url - Parsed URL for the POST.
   * @returns Whether the credentials match.
   */
  function sameHandshake(client: ClientState, req: IncomingMessage, url: URL): boolean {
    for (const key of ['authorization', 'cookie'] as const) {
      const expected = client.headers[key]
      if (typeof expected === 'string' && !sameCredential(expected, req.headers[key] ?? '')) {
        return false
      }
    }
    const expected = client.auth.token
    if (typeof expected !== 'string') return true
    const actual =
      url.searchParams.get('token') || (req.headers.authorization ?? '').replace(/^Bearer /, '')
    return sameCredential(expected, actual)
  }

  /**
   * Writes a JSON response with CORS headers.
   * @param res - The HTTP response.
   * @param status - HTTP status code.
   * @param body - Serializable response body.
   */
  function respondJson(res: ServerResponse, status: number, body: unknown): void {
    if (res.writableEnded || res.destroyed) return
    res.writeHead(status, { 'Content-Type': 'application/json', ...corsHeaders() })
    res.end(JSON.stringify(body))
  }

  /* ------------------------------------------------------------------ */
  /*  Join protocol helpers                                              */
  /* ------------------------------------------------------------------ */

  /**
   * Evaluates every registered join guard for a join request. No guards →
   * allow. Multiple guards → ALL must return true (AND). A guard that throws
   * denies the join (the error is logged, never swallowed).
   *
   * @param request - The join request under evaluation.
   * @returns The verdict, with an optional client-facing deny reason.
   */
  async function evaluateJoinGuards(
    request: JoinRequest,
  ): Promise<{ allowed: boolean; reason?: string }> {
    for (const guard of joinGuards) {
      try {
        if (!(await guard(request))) {
          return { allowed: false, reason: 'denied' }
        }
      } catch (error) {
        logger.warn(
          `Realtime join guard threw for room "${request.room}" (client "${request.clientId}") — denying join`,
          { error },
        )
        return { allowed: false, reason: 'guard error' }
      }
    }
    return { allowed: true }
  }

  /**
   * Sends a `molecule:presence` event to every member of a protocol room.
   *
   * @param room - The protocol room name.
   */
  function sendProtocolPresence(room: string): void {
    const members = protocolRooms.get(room)
    if (!members) return
    const presence = [...members.values()].map((p) => ({ clientId: p.clientId }))
    for (const clientId of members.keys()) {
      const client = clients.get(clientId)
      if (client && !client.response.writableEnded) {
        writeSSE(client.response, 'molecule:presence', { room, presence })
      }
    }
  }

  /**
   * Removes a client from one protocol room's tracking structures.
   *
   * @param client - The client to untrack.
   * @param room - The protocol room name.
   * @returns `true` when membership actually changed.
   */
  function untrackProtocolMember(client: ClientState, room: string): boolean {
    const members = protocolRooms.get(room)
    const removed = members?.delete(client.clientId) ?? false
    if (members && members.size === 0) protocolRooms.delete(room)
    client.protocolRooms.delete(room)
    return removed
  }

  /**
   * Evaluates guards for one room and joins (or denies) the client,
   * delivering the verdict on the client's SSE stream.
   *
   * @param client - The requesting client.
   * @param room - The room name to join.
   */
  async function handleProtocolJoin(client: ClientState, room: string): Promise<void> {
    const verdict = await evaluateJoinGuards({
      clientId: client.clientId,
      room,
      auth: client.auth,
      headers: client.headers,
    })
    if (client.response.writableEnded) {
      // The stream ended while guards were evaluating; nothing to join.
      return
    }
    if (!verdict.allowed) {
      writeSSE(client.response, 'molecule:join-denied', { room, reason: verdict.reason })
      return
    }
    let members = protocolRooms.get(room)
    if (!members) {
      members = new Map()
      protocolRooms.set(room, members)
    }
    const alreadyMember = members.has(client.clientId)
    if (!alreadyMember) {
      members.set(client.clientId, { clientId: client.clientId, joinedAt: new Date() })
      client.protocolRooms.add(room)
    }
    writeSSE(client.response, 'molecule:joined', { room })
    // Re-joins are acked (idempotent) but don't re-announce unchanged presence.
    if (!alreadyMember) sendProtocolPresence(room)
  }

  /**
   * Parses requested protocol rooms from the subscribe URL: repeatable
   * `room`/`rooms` params, each value comma-splittable.
   *
   * @param url - The parsed subscribe URL.
   * @returns The (deduplicated, ordered) requested room names.
   */
  function parseRequestedRooms(url: URL): string[] {
    const requested: string[] = []
    for (const [key, value] of url.searchParams) {
      if (key !== 'room' && key !== 'rooms') continue
      for (const part of value.split(',')) {
        const room = part.trim()
        if (room && !requested.includes(room)) requested.push(room)
      }
    }
    return requested
  }

  /**
   * Handles a reserved `molecule:*` event POSTed by a client. Join/leave
   * verdicts are delivered on the SSE stream (the protocol's event-based
   * contract); the POST response only acknowledges receipt or rejects
   * malformed/unauthorized sends.
   *
   * @param client - The sending client.
   * @param event - The reserved event name.
   * @param data - The POSTed `data` payload.
   * @param res - The POST response.
   */
  function handleProtocolPost(
    client: ClientState,
    event: string,
    data: unknown,
    res: ServerResponse,
  ): void {
    if (event === 'molecule:join') {
      const room = extractRoom(data)
      if (!room) {
        respondJson(res, 400, { error: 'Invalid join payload' })
        return
      }
      respondJson(res, 202, { ok: true })
      handleProtocolJoin(client, room).catch((error: unknown) => {
        // Defensive: the verdict path writes to the stream; a failure here
        // must not go unnoticed nor leave the client hanging.
        logger.error('Realtime SSE molecule:join handling failed — denying join', { error })
        if (!client.response.writableEnded) {
          writeSSE(client.response, 'molecule:join-denied', { room, reason: 'internal error' })
        }
      })
      return
    }

    if (event === 'molecule:leave') {
      const room = extractRoom(data)
      if (!room) {
        respondJson(res, 400, { error: 'Invalid leave payload' })
        return
      }
      const changed = untrackProtocolMember(client, room)
      // Ack is idempotent: leaving a room you're not in still acks.
      writeSSE(client.response, 'molecule:left', { room })
      if (changed) sendProtocolPresence(room)
      respondJson(res, 202, { ok: true })
      return
    }

    if (event === 'molecule:room-send') {
      if (typeof data !== 'object' || data === null) {
        respondJson(res, 400, { error: 'Invalid room-send payload' })
        return
      }
      const {
        room,
        event: innerEvent,
        data: innerData,
      } = data as { room?: unknown; event?: unknown; data?: unknown }
      if (
        typeof room !== 'string' ||
        room.length === 0 ||
        typeof innerEvent !== 'string' ||
        innerEvent.length === 0
      ) {
        respondJson(res, 400, { error: 'Invalid room-send payload' })
        return
      }
      if (!client.protocolRooms.has(room)) {
        // Sending into a room the client never protocol-joined is a client
        // protocol violation. Unlike the socket transports (which have no
        // reply channel for arbitrary messages and drop it at debug level),
        // SSE's POST is request/response — reject explicitly.
        respondJson(res, 403, { error: `Not joined to room "${room}"` })
        return
      }
      for (const handler of messageHandlers) {
        handler(room, client.clientId, innerEvent, innerData)
      }
      respondJson(res, 200, { ok: true })
      return
    }

    // Unknown reserved event — the molecule:* namespace is reserved for the
    // protocol; reject rather than dispatching to onMessage.
    respondJson(res, 400, { error: `Unknown reserved event "${event}"` })
  }

  /**
   * Removes a client from all rooms and cleans up.
   *
   * @param clientId - Stable identifier for the SSE subscriber.
   * @param reason - Human-readable explanation for the disconnect.
   */
  function removeClient(clientId: string, reason: string): void {
    const client = clients.get(clientId)
    if (!client) return

    for (const [roomId, state] of rooms) {
      const idx = state.room.clients.indexOf(clientId)
      if (idx !== -1) {
        state.room.clients.splice(idx, 1)
        state.presence.delete(clientId)

        if (state.room.clients.length === 0 && !state.options.persistent) {
          rooms.delete(roomId)
        }
      }
    }

    // Remove from all protocol rooms, announcing presence per room.
    for (const room of [...client.protocolRooms]) {
      untrackProtocolMember(client, room)
      sendProtocolPresence(room)
    }

    unlinkClientFromUser(client)

    const timer = keepAliveTimers.get(clientId)
    if (timer) {
      clearInterval(timer)
      keepAliveTimers.delete(clientId)
    }

    clients.delete(clientId)

    for (const handler of disconnectionHandlers) {
      handler(clientId, reason)
    }
  }

  /**
   * Joins a connected client into a server-authorized protocol room without
   * running client-side join guards.
   *
   * @param client - Connected client state.
   * @param room - Room name to join.
   */
  function joinServerAuthorizedRoom(client: ClientState, room: string): void {
    if (!room || client.response.writableEnded) return
    let members = protocolRooms.get(room)
    if (!members) {
      members = new Map()
      protocolRooms.set(room, members)
    }
    const alreadyMember = members.has(client.clientId)
    if (!alreadyMember) {
      members.set(client.clientId, { clientId: client.clientId, joinedAt: new Date() })
      client.protocolRooms.add(room)
      sendProtocolPresence(room)
    }
  }

  /**
   * Resolves the authenticated user ID from `routeOptions.getUserId` or
   * Express `res.locals.session?.userId ?? res.locals.user?.id`.
   *
   * @param req - Incoming HTTP request.
   * @param res - Outgoing HTTP response.
   * @param routeOptions - Optional route handler configuration.
   * @returns Authenticated user ID if present.
   */
  async function resolveRouteUserId(
    req: IncomingMessage,
    res: ServerResponse,
    routeOptions?: SseRouteHandlerOptions,
  ): Promise<string | undefined> {
    if (routeOptions?.getUserId) {
      return await routeOptions.getUserId(req, res)
    }
    const locals = (
      res as ServerResponse & {
        locals?: { session?: { userId?: unknown }; user?: { id?: unknown } }
      }
    ).locals
    const sessionUserId = locals?.session?.userId
    if (typeof sessionUserId === 'string' && sessionUserId.length > 0) return sessionUserId
    const directUserId = locals?.user?.id
    if (typeof directUserId === 'string' && directUserId.length > 0) return directUserId
    return undefined
  }

  /**
   * Delivers a broadcast event to matching local subscribers.
   *
   * @param roomId - Target room ID or protocol room name.
   * @param event - SSE event name.
   * @param data - Event payload.
   * @param options - Optional delivery metadata.
   * @returns `true` if a local room existed, `false` otherwise.
   */
  function deliverBroadcastLocal(
    roomId: string,
    event: string,
    data: unknown,
    options?: RealtimeSendOptions,
  ): boolean {
    const state = rooms.get(roomId)
    if (state) {
      for (const clientId of state.room.clients) {
        const client = clients.get(clientId)
        if (client && !client.response.writableEnded) {
          writeSSE(client.response, event, data, options)
        }
      }
      return true
    }

    const members = protocolRooms.get(roomId)
    if (members) {
      for (const clientId of members.keys()) {
        const client = clients.get(clientId)
        if (client && !client.response.writableEnded) {
          writeSSE(client.response, event, data, options)
        }
      }
      return true
    }

    return false
  }

  /**
   * Delivers an event to a single local client.
   *
   * @param clientId - Target client ID.
   * @param event - SSE event name.
   * @param data - Event payload.
   * @param options - Optional delivery metadata.
   * @returns `true` if the client is connected locally.
   */
  function deliverSendToLocal(
    clientId: string,
    event: string,
    data: unknown,
    options?: RealtimeSendOptions,
  ): boolean {
    const client = clients.get(clientId)
    if (!client) return false
    writeSSE(client.response, event, data, options)
    return true
  }

  /**
   * Force-disconnects a local client and tears down its SSE stream.
   *
   * @param clientId - Target client ID.
   * @param reason - Disconnect reason passed to disconnection handlers.
   */
  function disconnectLocal(clientId: string, reason: string): void {
    const client = clients.get(clientId)
    if (!client) return
    if (!client.response.writableEnded) {
      client.response.end()
    }
    removeClient(clientId, reason)
  }

  /**
   * Force-disconnects all local clients associated with `userId`.
   *
   * @param userId - Authenticated user ID.
   * @param reason - Disconnect reason passed to disconnection handlers.
   */
  function disconnectUserLocal(userId: string, reason: string): void {
    const ids = userClients.get(userId)
    if (!ids) return
    for (const clientId of [...ids]) {
      disconnectLocal(clientId, reason)
    }
  }

  /** Unsubscribe callback for active bus, if any. */
  let busUnsubscribe: (() => void) | undefined
  let subscribedBus: RealtimeBus | undefined

  const handleBusMessage = (message: RealtimeBusMessage): void => {
    if (closed || message.originId === instanceId) return
    if (message.type === 'broadcast' && message.roomId && message.event) {
      deliverBroadcastLocal(message.roomId, message.event, message.data, message.options)
    } else if (message.type === 'sendTo' && message.clientId && message.event) {
      deliverSendToLocal(message.clientId, message.event, message.data, message.options)
    } else if (message.type === 'disconnect' && message.clientId) {
      disconnectLocal(message.clientId, message.reason ?? 'disconnected by server')
    } else if (message.type === 'disconnectUser' && message.userId) {
      disconnectUserLocal(message.userId, message.reason ?? 'disconnected by server')
    }
  }

  /**
   * Resolves the active cross-instance bus (explicit `config.bus` or bonded
   * `getRealtimeBus()`), ensuring this instance is subscribed to it once.
   *
   * @returns The active bus, or `undefined` when running single-instance.
   */
  const resolveActiveBus = (): RealtimeBus | undefined => {
    const active = config.bus ?? getBondedRealtimeBus()
    if (active && subscribedBus !== active && !closed) {
      if (busUnsubscribe) {
        busUnsubscribe()
        busUnsubscribe = undefined
      }
      subscribedBus = active
      Promise.resolve(active.subscribe(handleBusMessage))
        .then((unsub) => {
          if (typeof unsub === 'function') {
            if (closed || subscribedBus !== active) unsub()
            else busUnsubscribe = unsub
          }
        })
        .catch((error: unknown) => {
          logger.error('Realtime SSE bus subscription failed', { error })
        })
    }
    return active
  }

  resolveActiveBus()

  /* ------------------------------------------------------------------ */
  /*  HTTP request handler                                               */
  /* ------------------------------------------------------------------ */

  /**
   * Primary HTTP handler that upgrades matching paths to SSE streams.
   *
   * @param req - Incoming HTTP request from Node's HTTP server.
   * @param res - HTTP response that may be converted into an event stream.
   */
  function handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    routeOptions?: SseRouteHandlerOptions,
    skipPathCheck = false,
  ): void {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)

    if (!skipPathCheck && url.pathname !== path) {
      // Attached to a shared server: another handler owns this path — do not
      // touch the response. Standalone: nothing else will ever respond, so
      // answer 404 instead of leaving the request hanging until the client
      // times out.
      if (ownServer) {
        res.writeHead(404, corsHeaders())
        res.end()
      }
      return
    }

    /* ----- CORS preflight ----- */
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...corsHeaders(),
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, Last-Event-ID',
      })
      res.end()
      return
    }

    /* ----- SSE stream ----- */
    if (req.method === 'GET') {
      const openStream = (userId: string | undefined, serverRooms: string[]): void => {
        if (res.writableEnded || res.destroyed) return
        const clientId = randomUUID()

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          ...corsHeaders(),
          ...customHeaders,
        })

        // Handshake auth: every query param except the room list, plus the
        // Authorization header when present (EventSource can't set headers,
        // but fetch-based SSE clients can).
        const auth: Record<string, unknown> = {}
        for (const [key, value] of url.searchParams) {
          if (key !== 'room' && key !== 'rooms' && key !== 'lastEventId') auth[key] = value
        }
        if (typeof req.headers.authorization === 'string') {
          auth.authorization = req.headers.authorization
        }

        const headerLastEventId = req.headers['last-event-id']
        const lastEventId =
          (typeof headerLastEventId === 'string' && headerLastEventId.length > 0
            ? headerLastEventId
            : undefined) ??
          url.searchParams.get('lastEventId') ??
          undefined

        const client: ClientState = {
          clientId,
          response: res,
          auth,
          headers: req.headers as Record<string, string | string[] | undefined>,
          protocolRooms: new Set(),
        }
        clients.set(clientId, client)
        if (userId) {
          linkClientToUser(client, userId)
        }

        // Send the client their ID
        writeSSE(res, 'connected', { clientId })

        // Keep-alive heartbeat
        const timer = setInterval(() => {
          writeFrame(res, ': keepalive\n\n')
        }, keepAliveInterval)
        keepAliveTimers.set(clientId, timer)

        const metadata: Record<string, unknown> = {
          remoteAddress: req.socket.remoteAddress,
          auth: client.auth,
          headers: client.headers,
        }
        if (userId !== undefined) metadata.userId = userId
        if (lastEventId !== undefined) metadata.lastEventId = lastEventId

        const connectionPromises: Array<Promise<void>> = []
        for (const handler of connectionHandlers) {
          try {
            const result = handler(clientId, metadata)
            if (result && typeof (result as Promise<unknown>).then === 'function') {
              connectionPromises.push(
                Promise.resolve(result)
                  .then((resolved) => {
                    if (
                      resolved &&
                      typeof resolved === 'object' &&
                      typeof resolved.userId === 'string' &&
                      resolved.userId.length > 0
                    ) {
                      linkClientToUser(client, resolved.userId)
                    }
                  })
                  .catch((error: unknown) => {
                    logger.error('Realtime SSE connection handler failed', { error })
                  }),
              )
            } else if (
              result &&
              typeof result === 'object' &&
              'userId' in result &&
              typeof result.userId === 'string' &&
              result.userId.length > 0
            ) {
              linkClientToUser(client, result.userId)
            }
          } catch (error) {
            logger.error('Realtime SSE connection handler failed', { error })
          }
        }

        for (const room of serverRooms) {
          joinServerAuthorizedRoom(client, room)
        }

        // Replay missed events if client reconnected with Last-Event-ID / ?lastEventId=
        if (lastEventId && resumeHandlers.length > 0) {
          void (async () => {
            if (connectionPromises.length > 0) await Promise.all(connectionPromises)
            const resumeContext = {
              clientId,
              lastEventId,
              userId: client.userId,
              auth: client.auth,
              headers: client.headers,
              send: async (
                event: string,
                data: unknown,
                options?: RealtimeSendOptions,
              ): Promise<void> => {
                if (!client.response.writableEnded && !client.response.destroyed) {
                  writeSSE(client.response, event, data, options)
                }
              },
            }
            for (const handler of resumeHandlers) {
              const returned = await handler(resumeContext)
              if (returned && typeof returned === 'object') {
                if (Symbol.asyncIterator in returned) {
                  for await (const item of returned as AsyncIterable<RealtimeEvent>) {
                    if (client.response.writableEnded || client.response.destroyed) break
                    await resumeContext.send(
                      item.event,
                      item.data,
                      item.id !== undefined ? { id: item.id } : undefined,
                    )
                  }
                } else if (Symbol.iterator in returned) {
                  for (const item of returned as Iterable<RealtimeEvent>) {
                    if (client.response.writableEnded || client.response.destroyed) break
                    await resumeContext.send(
                      item.event,
                      item.data,
                      item.id !== undefined ? { id: item.id } : undefined,
                    )
                  }
                }
              }
            }
          })().catch((error: unknown) => {
            logger.error('Realtime SSE resume handler failed', { error })
          })
        }

        // Join-at-subscribe: process ?room=/?rooms= requests sequentially so
        // per-room verdict events arrive in request order after `connected`.
        const requestedRooms = parseRequestedRooms(url)
        if (requestedRooms.length > 0) {
          void (async () => {
            for (const room of requestedRooms) {
              await handleProtocolJoin(client, room)
            }
          })().catch((error: unknown) => {
            // Defensive: subscribe-time joins must never crash the stream.
            logger.error('Realtime SSE join-at-subscribe failed', { error })
          })
        }

        req.on('close', () => {
          removeClient(clientId, 'connection closed')
        })
      }

      if (routeOptions) {
        void (async () => {
          const userId = await resolveRouteUserId(req, res, routeOptions)
          if (routeOptions.requireUser && !userId) {
            respondJson(res, 401, { error: 'Unauthorized' })
            return
          }
          const serverRooms =
            typeof routeOptions.rooms === 'function'
              ? await routeOptions.rooms(req, res, userId)
              : (routeOptions.rooms ?? [])
          openStream(userId, serverRooms)
        })().catch((error: unknown) => {
          logger.error('Realtime SSE route setup failed', { error })
          respondJson(res, 500, { error: 'Internal error' })
        })
      } else {
        openStream(undefined, [])
      }

      return
    }

    /* ----- Client-to-server messages ----- */
    if (req.method === 'POST') {
      readBody(req)
        .then((body) => {
          if (body === null) {
            respondJson(res, 413, { error: 'Message is too large' })
            return
          }
          let parsed: {
            clientId?: string
            event?: string
            data?: unknown
            room?: string
          }
          try {
            parsed = JSON.parse(body) as typeof parsed
          } catch (_error) {
            // Client sent malformed JSON; the 400 response fully conveys the
            // failure — the parse error itself carries no additional context
            // worth surfacing in server logs.
            respondJson(res, 400, { error: 'Invalid JSON' })
            return
          }

          if (!parsed || typeof parsed.clientId !== 'string' || !parsed.clientId) {
            respondJson(res, 400, { error: 'Missing clientId' })
            return
          }

          const client = clients.get(parsed.clientId)
          if (!client || !sameHandshake(client, req, url)) {
            respondJson(res, 404, { error: 'Unknown clientId' })
            return
          }

          const event = parsed.event === undefined ? 'message' : parsed.event
          if (typeof event !== 'string' || !event || /[\r\n]/.test(event)) {
            respondJson(res, 400, { error: 'Invalid event' })
            return
          }
          const data = parsed.data

          // Reserved protocol events are handled by the protocol dispatcher —
          // never dispatched to onMessage.
          if (event.startsWith('molecule:')) {
            handleProtocolPost(client, event, data, res)
            return
          }

          for (const [roomId, state] of rooms) {
            if (parsed.room && parsed.room !== roomId) {
              continue
            }
            if (state.room.clients.includes(parsed.clientId)) {
              for (const handler of messageHandlers) {
                handler(roomId, parsed.clientId, event, data)
              }
            }
          }

          // …and dispatch for every protocol room the client has joined.
          for (const room of client.protocolRooms) {
            if (parsed.room && parsed.room !== room) {
              continue
            }
            for (const handler of messageHandlers) {
              handler(room, client.clientId, event, data)
            }
          }

          respondJson(res, 200, { ok: true })
        })
        .catch((error: unknown) => {
          // Reading the body failed (aborted/errored request) — the 500
          // response conveys it to the client; log for the server side.
          const errorType = error instanceof Error ? error.constructor.name : typeof error
          logger.debug('Realtime SSE POST failed', { errorType })
          respondJson(res, 500, { error: 'Internal error' })
        })

      return
    }

    /* ----- Unsupported method ----- */
    res.writeHead(405, corsHeaders())
    res.end()
  }

  /* ------------------------------------------------------------------ */
  /*  Attach to HTTP server                                              */
  /* ------------------------------------------------------------------ */

  /** The standalone server this provider created itself, if any. */
  let ownServer: HttpServer | undefined

  /** The server (own or given/attached) currently serving `handleRequest`. */
  let attachedServer: HttpServer | undefined

  /**
   * When attached to a SHARED server that already has `request` listeners (e.g.
   * Express via `http.createServer(app)`), we replace them with a single
   * dispatcher so exactly one responder handles each request. These hold the
   * installed dispatcher + the displaced listeners so `close()` can restore them.
   */
  let sharedDispatcher: ((req: IncomingMessage, res: ServerResponse) => void) | undefined
  let displacedListeners: Array<(req: IncomingMessage, res: ServerResponse) => void> = []

  /**
   * Attaches the SSE routes to `server` (shared-port path), or — when no
   * `server` is given — creates and binds a standalone HTTP server on the
   * resolved port. Idempotent: a second call (either path) is a no-op, so
   * both an eager construction-time bind and a later `attachHttpServer()`
   * call are safe to compose.
   *
   * @param server - An existing HTTP server to share; omitted for standalone mode.
   */
  const attach = (server?: HttpServer): void => {
    if (attachedServer) return
    if (server) {
      attachedServer = server
      const existing = server.listeners('request') as Array<
        (req: IncomingMessage, res: ServerResponse) => void
      >
      if (existing.length === 0) {
        // Nothing else owns this server's requests (e.g. a bare
        // `http.createServer()`) — attach directly.
        server.on('request', handleRequest)
      } else {
        // SHARED server (e.g. Express via `http.createServer(app)`): it already
        // has a request handler. Two independent 'request' listeners would BOTH
        // try to respond — Express 404s our path, then our SSE `writeHead` hits
        // ERR_HTTP_HEADERS_SENT and crashes the process on request-end. Install a
        // single dispatcher: our `path` → `handleRequest`; everything else → the
        // pre-existing handler(s). Exactly one responder per request.
        displacedListeners = existing.slice()
        server.removeAllListeners('request')
        sharedDispatcher = (req, res): void => {
          const pathname = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
            .pathname
          if (pathname === path) {
            handleRequest(req, res)
          } else {
            for (const listener of displacedListeners) listener.call(server, req, res)
          }
        }
        server.on('request', sharedDispatcher)
      }
      return
    }
    ownServer = createServer(handleRequest)
    attachedServer = ownServer
    // A standalone server's 'error' event (e.g. EADDRINUSE when the resolved
    // port is already taken) has no default listener — without one it
    // crashes the process with an unattributed uncaught exception. Logging
    // it here names the bond and the port so an executor debugging the crash
    // has something to act on instead of a bare stack trace.
    ownServer.on('error', (error: Error) => {
      logger.error(
        `Realtime SSE server error binding standalone port ${String(port)} — realtime ` +
          'connections will not work until this is resolved. If deploying behind a shared ' +
          'HTTP server or a container/proxy, use deferAttach + attachHttpServer(server) ' +
          'instead of a standalone port.',
        { error },
      )
    })
    ownServer.listen(port)
  }

  // Bind timing:
  // - A given `httpServer` is itself an explicit attach step (the caller
  //   already decided where the transport lives) — binds immediately
  //   regardless of `deferAttach`.
  // - An explicit `config.port` is likewise an explicit instruction to run a
  //   standalone server — binds immediately (keeps existing standalone
  //   callers working unchanged).
  // - Otherwise (true zero-config — no `httpServer`, no `port` — or an
  //   explicit `deferAttach: true`) the provider does NOT bind anything.
  //   Zero-config used to eagerly bind a standalone port derived from
  //   ambient `SSE_PORT`/`PORT` env vars (or 3000), which silently collides
  //   with the API's own port in a container/proxy that doesn't expose a
  //   second port — creating a provider must never bind a port as a side
  //   effect. It waits for `attachHttpServer()`; a caller who genuinely
  //   wants a standalone bind should pass `{ port }` explicitly.
  if (httpServer) {
    attach(httpServer)
  } else if (config.port !== undefined && !deferAttach) {
    attach()
  } else if (!deferAttach) {
    logger.info(
      `Realtime SSE provider created with no port or httpServer — deferring until attachHttpServer(server) is called. ` +
        `Pass { port } (e.g. { port: ${String(port)} }) to bind a standalone server immediately instead.`,
    )
  }

  /* ------------------------------------------------------------------ */
  /*  Provider implementation                                            */
  /* ------------------------------------------------------------------ */

  const provider: SseRealtimeProvider = {
    async createRoom(name: string, options: RoomOptions = {}): Promise<Room> {
      roomCounter += 1
      const id = `room_${String(roomCounter)}`
      const room: Room = { id, name, clients: [], metadata: options.metadata }
      rooms.set(id, { room, options, presence: new Map() })
      return { ...room }
    },

    async joinRoom(roomId: string, clientId: string): Promise<void> {
      const state = rooms.get(roomId)
      if (!state) {
        throw new Error(`Room "${roomId}" does not exist`)
      }

      if (state.options.maxClients && state.room.clients.length >= state.options.maxClients) {
        throw new Error(`Room "${roomId}" is full (max ${String(state.options.maxClients)})`)
      }

      if (state.room.clients.includes(clientId)) {
        return
      }

      state.room.clients.push(clientId)
      state.presence.set(clientId, { clientId, joinedAt: new Date() })
    },

    async leaveRoom(roomId: string, clientId: string): Promise<void> {
      const state = rooms.get(roomId)
      if (!state) {
        throw new Error(`Room "${roomId}" does not exist`)
      }

      const idx = state.room.clients.indexOf(clientId)
      if (idx === -1) {
        return
      }

      state.room.clients.splice(idx, 1)
      state.presence.delete(clientId)

      if (state.room.clients.length === 0 && !state.options.persistent) {
        rooms.delete(roomId)
      }
    },

    async broadcast(
      roomId: string,
      event: string,
      data: unknown,
      options?: RealtimeSendOptions,
    ): Promise<void> {
      const delivered = deliverBroadcastLocal(roomId, event, data, options)
      const activeBus = resolveActiveBus()
      if (activeBus) {
        await activeBus.publish({
          type: 'broadcast',
          roomId,
          event,
          data,
          options,
          originId: instanceId,
        })
        return
      }
      if (!delivered) {
        throw new Error(`Room "${roomId}" does not exist`)
      }
    },

    async sendTo(
      clientId: string,
      event: string,
      data: unknown,
      options?: RealtimeSendOptions,
    ): Promise<void> {
      const delivered = deliverSendToLocal(clientId, event, data, options)
      const activeBus = resolveActiveBus()
      if (activeBus) {
        await activeBus.publish({
          type: 'sendTo',
          clientId,
          event,
          data,
          options,
          originId: instanceId,
        })
        return
      }
      if (!delivered) {
        throw new Error(`Client "${clientId}" is not connected`)
      }
    },

    onMessage(handler: MessageHandler): void {
      messageHandlers.push(handler)
    },

    onConnection(handler: ConnectionHandler): void {
      connectionHandlers.push(handler)
    },

    onDisconnection(handler: DisconnectionHandler): void {
      disconnectionHandlers.push(handler)
    },

    onJoinRequest(guard: JoinGuard): void {
      joinGuards.push(guard)
    },

    onResume(handler: ResumeHandler): void {
      resumeHandlers.push(handler)
    },

    associateUser(clientId: string, userId: string): void {
      const client = clients.get(clientId)
      if (client) linkClientToUser(client, userId)
    },

    async disconnect(clientId: string, reason = 'disconnected by server'): Promise<void> {
      disconnectLocal(clientId, reason)
      const activeBus = resolveActiveBus()
      if (activeBus) {
        await activeBus.publish({
          type: 'disconnect',
          clientId,
          reason,
          originId: instanceId,
        })
      }
    },

    async disconnectUser(userId: string, reason = 'disconnected by server'): Promise<void> {
      disconnectUserLocal(userId, reason)
      const activeBus = resolveActiveBus()
      if (activeBus) {
        await activeBus.publish({
          type: 'disconnectUser',
          userId,
          reason,
          originId: instanceId,
        })
      }
    },

    handleHttpRequest(
      req: IncomingMessage,
      res: ServerResponse,
      routeOptions?: SseRouteHandlerOptions,
    ): void {
      handleRequest(req, res, routeOptions, true)
    },

    createExpressHandler(
      routeOptions?: SseRouteHandlerOptions,
    ): (req: IncomingMessage, res: ServerResponse) => void {
      return (req, res) => {
        handleRequest(req, res, routeOptions ?? {}, true)
      }
    },

    createSseHandler(
      routeOptions?: SseRouteHandlerOptions,
    ): (req: IncomingMessage, res: ServerResponse) => void {
      return (req, res) => {
        handleRequest(req, res, routeOptions ?? {}, true)
      }
    },

    async getPresence(roomId: string): Promise<PresenceInfo[]> {
      const state = rooms.get(roomId)
      if (state) {
        return [...state.presence.values()]
      }
      const members = protocolRooms.get(roomId)
      if (members) {
        return [...members.values()]
      }
      throw new Error(`Room "${roomId}" does not exist`)
    },

    async getRooms(): Promise<Room[]> {
      const managed = [...rooms.values()].map((s) => ({ ...s.room }))
      // Protocol rooms are keyed by name; surface them with id === name.
      const protocol = [...protocolRooms.entries()].map(([name, members]) => ({
        id: name,
        name,
        clients: [...members.keys()],
      }))
      return [...managed, ...protocol]
    },

    attachHttpServer(server: HttpServer): void {
      // Deferred path: attach the SSE routes to the API's HTTP server now
      // that it exists, so SSE shares the API port. No-op if already
      // attached/bound (matches the ws/socketio sibling bonds).
      attach(server)
    },

    async close(): Promise<void> {
      // Idempotent: a second close() (double teardown is a normal shutdown
      // pattern) must not reject with Node's ERR_SERVER_NOT_RUNNING.
      if (closed) return
      closed = true
      if (busUnsubscribe) {
        busUnsubscribe()
        busUnsubscribe = undefined
      }
      if (subscribedBus?.close) {
        await subscribedBus.close()
      }
      subscribedBus = undefined
      // Clear keep-alive timers
      for (const timer of keepAliveTimers.values()) {
        clearInterval(timer)
      }
      keepAliveTimers.clear()

      // End all client connections
      for (const client of clients.values()) {
        if (!client.response.writableEnded) {
          client.response.end()
        }
      }

      rooms.clear()
      protocolRooms.clear()
      clients.clear()
      userClients.clear()
      messageHandlers.length = 0
      connectionHandlers.length = 0
      disconnectionHandlers.length = 0
      joinGuards.length = 0
      resumeHandlers.length = 0

      // Detach from a shared server (given at construction OR attached later
      // via attachHttpServer) so a closed provider stops serving new SSE
      // subscriptions on its path (previously the listener stayed attached
      // and kept accepting clients after close()). A standalone `ownServer`
      // is fully closed below instead of just detached.
      if (attachedServer && attachedServer !== ownServer) {
        if (sharedDispatcher) {
          // Remove our dispatcher and restore the server's original request
          // handler(s), so a closed provider stops intercepting its path without
          // knocking out the shared (Express) server.
          attachedServer.removeListener('request', sharedDispatcher)
          for (const listener of displacedListeners) attachedServer.on('request', listener)
          sharedDispatcher = undefined
          displacedListeners = []
        } else {
          attachedServer.off('request', handleRequest)
        }
      }

      if (ownServer) {
        await new Promise<void>((resolve, reject) => {
          ownServer!.close((err) => {
            // A standalone server whose bind FAILED (e.g. the resolved port
            // was already taken — see the 'error' handler in `attach()`)
            // never reaches 'listening', so Node's own close() reports
            // ERR_SERVER_NOT_RUNNING. From close()'s perspective that is
            // already the desired end state, not a teardown failure — treat
            // it the same as the idempotent double-close case above rather
            // than rejecting a caller that is doing the right thing by
            // calling close() after a bind error.
            if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
              reject(err)
            } else {
              resolve()
            }
          })
        })
      }
    },
  }

  return provider
}

/**
 * Returns an Express / Node HTTP route handler backed by either an explicit
 * {@link SseRealtimeProvider} or the currently bonded realtime provider, so SSE
 * endpoints can be mounted directly behind authentication middleware and read
 * identity from `res.locals`.
 *
 * @param providerOrOptions - Either an {@link SseRealtimeProvider} or {@link SseRouteHandlerOptions} (using the bonded provider).
 * @param routeOptions - Route configuration when the first argument is an explicit provider.
 * @returns An Express-compatible `(req, res) => void` request handler.
 */
export function createSseHandler(
  providerOrOptions?: SseRealtimeProvider | SseRouteHandlerOptions,
  routeOptions?: SseRouteHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => void {
  const isProvider =
    providerOrOptions !== undefined &&
    typeof (providerOrOptions as Partial<SseRealtimeProvider>).handleHttpRequest === 'function'
  const explicitProvider = isProvider ? (providerOrOptions as SseRealtimeProvider) : undefined
  const opts = isProvider
    ? (routeOptions ?? {})
    : ((providerOrOptions as SseRouteHandlerOptions) ?? {})

  return (req, res) => {
    const active = explicitProvider ?? getBondedRealtimeProvider()
    if (!active || typeof active.handleHttpRequest !== 'function') {
      throw new Error(
        'Bonded realtime provider is not an SSE provider with handleHttpRequest(). Bond @molecule/api-realtime-sse first.',
      )
    }
    active.handleHttpRequest(req, res, opts)
  }
}
