/**
 * Pusher Channels implementation of the molecule RealtimeProvider interface.
 *
 * Pusher holds the client connections; this bond is the server half: it
 * publishes events over Pusher's HTTP API, decides and signs channel
 * subscriptions, and reads Pusher's webhooks. Mapping of the core interface:
 *
 * - **Client id** = the connection's Pusher `socket_id`. Each client owns the
 *   channel `clientChannelName(socketId)`; authorizing it runs the
 *   `onConnection` handlers, and the webhook that reports it vacated runs the
 *   `onDisconnection` handlers.
 * - **Rooms joined by name** (the client-initiated join protocol) are Pusher
 *   channels: `roomChannelName(room, channelType)`. A client joins by
 *   subscribing; Pusher's client calls `POST {path}/auth`, where the
 *   `onJoinRequest` guards decide (no guards → allow; ALL must return true; a
 *   throwing guard denies). `broadcast(room, …)` publishes to that channel.
 * - **Managed rooms** (`createRoom()` / `joinRoom()`, `room_N` ids) are
 *   member lists in this process: `broadcast(room.id, …)` publishes to each
 *   member's own client channel, so `joinRoom()` / `leaveRoom()` take effect
 *   with no action by the client.
 * - **Client → server messages** are Pusher client events (`client-<event>`
 *   on a room channel), delivered by the `client_event` webhook to the
 *   `onMessage` handlers with the `client-` prefix removed.
 *
 * @module
 */

import type { Server as HttpServer } from 'node:http'
import type { Server as HttpsServer } from 'node:https'

import './secrets.js'

import { getLogger } from '@molecule/api-bond'
import type {
  ConnectionHandler,
  DisconnectionHandler,
  JoinGuard,
  JoinRequest,
  MessageHandler,
  PresenceInfo,
  Room,
  RoomOptions,
} from '@molecule/api-realtime'

import {
  clientChannelName,
  isSocketId,
  parseChannelName,
  roomChannelName,
  roomChannelPrefix,
} from './channels.js'
import { PusherAuthDeniedError, PusherWebhookError } from './errors.js'
import { createHttpEndpoints } from './http.js'
import { signChannelAuth, signUserAuth, verifyWebhookSignature } from './signing.js'
import { getClient, resolveSigningCredentials } from './transport.js'
import type {
  PusherChannelAuthRequest,
  PusherChannelAuthResponse,
  PusherRealtimeConfig,
  PusherRealtimeProvider,
  PusherRequestHeaders,
  PusherUserAuthRequest,
  PusherUserAuthResponse,
  PusherWebhook,
  PusherWebhookEvent,
} from './types.js'
import { parseWebhookPayload, readHeader } from './webhook.js'

const logger = getLogger()

/** Pusher's limit on the length of an event name. */
const MAX_EVENT_NAME_LENGTH = 200

/** Pusher's limit on the channels one `POST /events` may name. */
const MAX_CHANNELS_PER_EVENT = 100

/** The prefix Pusher requires on every client event name. */
const CLIENT_EVENT_PREFIX = 'client-'

/** Default for {@link PusherRealtimeConfig.webhookMaxAgeMs}: Pusher's own ±600 s window. */
const DEFAULT_WEBHOOK_MAX_AGE_MS = 600_000

/**
 * The most client → user associations kept in memory. A client leaves the map
 * when its channel is reported vacated; without webhooks nothing reports
 * that, so the oldest association is dropped past this size.
 */
const MAX_TRACKED_CLIENTS = 50_000

/**
 * Internal state of a managed room.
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
 * Whether a value is a non-null object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Checks an event name against Pusher's rules before anything is sent.
 *
 * @param event - The event name.
 * @returns The event name.
 * @throws {TypeError} When the name is empty or longer than Pusher allows.
 */
const assertEventName = (event: string): string => {
  if (typeof event !== 'string' || event.length === 0) {
    throw new TypeError('An event name must be a non-empty string')
  }
  if (event.length > MAX_EVENT_NAME_LENGTH) {
    throw new TypeError(
      `Event name is ${String(event.length)} characters; Pusher allows ${String(MAX_EVENT_NAME_LENGTH)}`,
    )
  }
  return event
}

/**
 * Reads the member ids out of a `GET /channels/<channel>/users` response.
 *
 * @param response - The parsed response body.
 * @returns The ids of the channel's members.
 */
const readUserIds = (response: unknown): string[] => {
  if (!isRecord(response) || !Array.isArray(response.users)) return []
  const ids: string[] = []
  for (const user of response.users) {
    if (isRecord(user) && (typeof user.id === 'string' || typeof user.id === 'number')) {
      ids.push(String(user.id))
    }
  }
  return ids
}

/**
 * Reads the channel names out of a `GET /channels` response.
 *
 * @param response - The parsed response body.
 * @returns The names of the occupied channels.
 */
const readChannelNames = (response: unknown): string[] =>
  isRecord(response) && isRecord(response.channels) ? Object.keys(response.channels) : []

/**
 * Creates a Pusher Channels-backed {@link PusherRealtimeProvider}. Creating a
 * provider reads no secret, opens no connection and binds no port.
 *
 * @param config - Pusher provider configuration.
 * @returns A `RealtimeProvider` backed by Pusher Channels.
 * @throws {TypeError} When `channelType` or `path` is invalid.
 */
export function createProvider(config: PusherRealtimeConfig = {}): PusherRealtimeProvider {
  const channelType = config.channelType ?? 'private'
  if (channelType !== 'private' && channelType !== 'presence') {
    throw new TypeError(
      `channelType must be 'private' or 'presence' (got ${JSON.stringify(config.channelType)})`,
    )
  }
  const webhookMaxAgeMs = config.webhookMaxAgeMs ?? DEFAULT_WEBHOOK_MAX_AGE_MS

  /** Managed rooms, by `room_N` id. */
  const rooms = new Map<string, RoomState>()

  /** The user each known client belongs to. */
  const clientUsers = new Map<string, string>()

  /** The known clients of each user. */
  const userClients = new Map<string, Set<string>>()

  /** Registered event handlers. */
  const messageHandlers: MessageHandler[] = []
  const connectionHandlers: ConnectionHandler[] = []
  const disconnectionHandlers: DisconnectionHandler[] = []

  /** Registered join guards for room subscriptions. */
  const joinGuards: JoinGuard[] = []

  /** Room ID counter. */
  let roomCounter = 0

  /** Set once close() has run — makes shutdown idempotent. */
  let closed = false

  /**
   * Forgets which user a client belongs to.
   *
   * @param clientId - The client to unlink.
   */
  function unlinkClient(clientId: string): void {
    const userId = clientUsers.get(clientId)
    if (userId === undefined) return
    clientUsers.delete(clientId)
    const clients = userClients.get(userId)
    if (clients) {
      clients.delete(clientId)
      if (clients.size === 0) userClients.delete(userId)
    }
  }

  /**
   * Associates a client with an authenticated user ID.
   *
   * @param clientId - The client's socket id.
   * @param userId - Authenticated user ID.
   */
  function linkClientToUser(clientId: string, userId: string): void {
    if (clientUsers.get(clientId) === userId) return
    unlinkClient(clientId)
    if (clientUsers.size >= MAX_TRACKED_CLIENTS) {
      const oldest = clientUsers.keys().next().value
      if (oldest !== undefined) unlinkClient(oldest)
    }
    clientUsers.set(clientId, userId)
    let clients = userClients.get(userId)
    if (!clients) {
      clients = new Set()
      userClients.set(userId, clients)
    }
    clients.add(clientId)
  }

  /**
   * Removes a client from every managed room and forgets its user.
   *
   * @param clientId - The client that is gone.
   */
  function forgetClient(clientId: string): void {
    for (const [roomId, state] of rooms) {
      const index = state.room.clients.indexOf(clientId)
      if (index === -1) continue
      state.room.clients.splice(index, 1)
      state.presence.delete(clientId)
      if (state.room.clients.length === 0 && !state.options.persistent) rooms.delete(roomId)
    }
    unlinkClient(clientId)
  }

  /**
   * Publishes one event to a list of channels, at most
   * {@link MAX_CHANNELS_PER_EVENT} a request.
   *
   * @param operation - The provider operation, for failure telemetry.
   * @param channels - The Pusher channels to publish to.
   * @param event - The event name.
   * @param data - The event payload.
   */
  async function publish(
    operation: string,
    channels: string[],
    event: string,
    data: unknown,
  ): Promise<void> {
    const name = assertEventName(event)
    // Pusher carries the payload as a string; every client library parses it
    // back as JSON. A value with no JSON form (undefined, a function) is null.
    const payload = JSON.stringify(data) ?? 'null'
    const requests: Array<Promise<unknown>> = []
    for (let start = 0; start < channels.length; start += MAX_CHANNELS_PER_EVENT) {
      requests.push(
        getClient().request({
          operation,
          method: 'POST',
          path: '/events',
          body: {
            name,
            channels: channels.slice(start, start + MAX_CHANNELS_PER_EVENT),
            data: payload,
          },
        }),
      )
    }
    await Promise.all(requests)
  }

  /**
   * Evaluates every registered join guard for a join request. No guards →
   * allow. Multiple guards → ALL must return true (AND). A guard that throws
   * denies the join (the error is logged, never swallowed).
   *
   * @param request - The join request under evaluation.
   * @returns The verdict, with a client-facing deny reason.
   */
  async function evaluateJoinGuards(
    request: JoinRequest,
  ): Promise<{ allowed: true } | { allowed: false; reason: string }> {
    for (const guard of joinGuards) {
      try {
        if (!(await guard(request))) return { allowed: false, reason: 'denied' }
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
   * Runs the connection handlers for a client that authorized its own
   * channel, associating the client with a `userId` a handler returns.
   *
   * @param clientId - The client's socket id.
   * @param metadata - Connection metadata handed to each handler.
   */
  async function runConnectionHandlers(
    clientId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    for (const handler of connectionHandlers) {
      try {
        const result = await handler(clientId, metadata)
        if (
          typeof result === 'object' &&
          result !== null &&
          typeof result.userId === 'string' &&
          result.userId.length > 0
        ) {
          linkClientToUser(clientId, result.userId)
        }
      } catch (error) {
        logger.error('Realtime Pusher connection handler failed', { error })
      }
    }
  }

  /**
   * Checks a webhook's key and signature.
   *
   * @param rawBody - The request body exactly as received.
   * @param headers - The request headers.
   * @returns `true` when the webhook was signed with this app's secret.
   */
  function isSignedWebhook(rawBody: string | Uint8Array, headers: PusherRequestHeaders): boolean {
    const { key, secret } = resolveSigningCredentials()
    const signature = readHeader(headers, 'x-pusher-signature')
    return (
      signature !== undefined &&
      readHeader(headers, 'x-pusher-key') === key &&
      verifyWebhookSignature({ secret, rawBody, signature })
    )
  }

  /**
   * Hands one verified webhook event to the handlers it concerns. A handler
   * that throws is logged and does not stop the others.
   *
   * @param event - The webhook event.
   */
  function dispatchWebhookEvent(event: PusherWebhookEvent): void {
    if (
      event.name === 'client_event' &&
      event.room !== undefined &&
      event.clientId !== undefined &&
      event.event?.startsWith(CLIENT_EVENT_PREFIX)
    ) {
      const name = event.event.slice(CLIENT_EVENT_PREFIX.length)
      // Reserved `molecule:*` events are never dispatched to onMessage.
      if (name.length === 0 || name.startsWith('molecule:')) return
      for (const handler of messageHandlers) {
        try {
          handler(event.room, event.clientId, name, event.data)
        } catch (error) {
          logger.error('Realtime Pusher message handler failed', { error })
        }
      }
      return
    }

    if (event.name === 'channel_vacated' && event.channel !== undefined) {
      const target = parseChannelName(event.channel)
      if (target?.kind !== 'client') return
      forgetClient(target.clientId)
      for (const handler of disconnectionHandlers) {
        try {
          handler(target.clientId, 'connection closed')
        } catch (error) {
          logger.error('Realtime Pusher disconnection handler failed', { error })
        }
      }
    }
  }

  const provider: PusherRealtimeProvider = {
    async createRoom(name: string, options: RoomOptions = {}): Promise<Room> {
      roomCounter += 1
      const id = `room_${String(roomCounter)}`
      const room: Room = { id, name, clients: [], metadata: options.metadata }
      rooms.set(id, { room, options, presence: new Map() })
      return { ...room, clients: [] }
    },

    async joinRoom(roomId: string, clientId: string): Promise<void> {
      const state = rooms.get(roomId)
      if (!state) {
        throw new Error(`Room "${roomId}" does not exist`)
      }
      // Fails here, not at the next broadcast, when the id is not a socket id.
      clientChannelName(clientId)

      if (state.room.clients.includes(clientId)) {
        return
      }

      if (state.options.maxClients && state.room.clients.length >= state.options.maxClients) {
        throw new Error(`Room "${roomId}" is full (max ${String(state.options.maxClients)})`)
      }

      state.room.clients.push(clientId)
      state.presence.set(clientId, { clientId, joinedAt: new Date() })
    },

    async leaveRoom(roomId: string, clientId: string): Promise<void> {
      const state = rooms.get(roomId)
      if (!state) {
        throw new Error(`Room "${roomId}" does not exist`)
      }

      const index = state.room.clients.indexOf(clientId)
      if (index === -1) {
        return
      }

      state.room.clients.splice(index, 1)
      state.presence.delete(clientId)

      if (state.room.clients.length === 0 && !state.options.persistent) {
        rooms.delete(roomId)
      }
    },

    async broadcast(roomId: string, event: string, data: unknown): Promise<void> {
      const state = rooms.get(roomId)
      if (state) {
        // A managed room: the server holds the member list, so the event goes
        // to each member's own channel.
        await publish('broadcast', state.room.clients.map(clientChannelName), event, data)
        return
      }
      await publish('broadcast', [roomChannelName(roomId, channelType)], event, data)
    },

    async sendTo(clientId: string, event: string, data: unknown): Promise<void> {
      await publish('sendTo', [clientChannelName(clientId)], event, data)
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

    associateUser(clientId: string, userId: string): void {
      if (isSocketId(clientId) && userId.length > 0) linkClientToUser(clientId, userId)
    },

    async disconnectUser(userId: string): Promise<void> {
      if (typeof userId !== 'string' || userId.length === 0) {
        throw new TypeError('A user id must be a non-empty string')
      }
      // Local state first: whatever Pusher answers, the user's clients stop
      // receiving managed-room broadcasts.
      for (const clientId of [...(userClients.get(userId) ?? [])]) forgetClient(clientId)
      await getClient().request({
        operation: 'disconnectUser',
        method: 'POST',
        path: `/users/${encodeURIComponent(userId)}/terminate_connections`,
        body: {},
      })
    },

    async getPresence(roomId: string): Promise<PresenceInfo[]> {
      const state = rooms.get(roomId)
      if (state) {
        return [...state.presence.values()]
      }
      if (channelType !== 'presence') {
        throw new Error(
          `Presence of room "${roomId}" is not available: Pusher only lists the members of presence ` +
            "channels. Create the provider with { channelType: 'presence' } (Pusher allows 100 members " +
            'a room) and subscribe clients with the same type.',
        )
      }
      const response = await getClient().request({
        operation: 'getPresence',
        method: 'GET',
        path: `/channels/${roomChannelName(roomId, 'presence')}/users`,
      })
      // Pusher does not report when a member joined: joinedAt is the time of
      // this query.
      const queriedAt = Date.now()
      return readUserIds(response).map((clientId) => ({ clientId, joinedAt: new Date(queriedAt) }))
    },

    async getRooms(): Promise<Room[]> {
      const managed = [...rooms.values()].map((state) => ({
        ...state.room,
        clients: [...state.room.clients],
      }))
      const response = await getClient().request({
        operation: 'getRooms',
        method: 'GET',
        path: '/channels',
        params: { filter_by_prefix: roomChannelPrefix(channelType) },
      })
      // Occupied rooms are surfaced with id === name. Pusher's channel list
      // carries no members: getPresence(room.id) lists them.
      const occupied: Room[] = []
      for (const channelName of readChannelNames(response)) {
        const target = parseChannelName(channelName)
        if (target?.kind === 'room' && target.type === channelType) {
          occupied.push({ id: target.room, name: target.room, clients: [] })
        }
      }
      return [...managed, ...occupied]
    },

    async authenticateChannel(
      request: PusherChannelAuthRequest,
    ): Promise<PusherChannelAuthResponse> {
      const { key, secret } = resolveSigningCredentials()
      const { socketId, channelName } = request
      if (!isSocketId(socketId)) throw new PusherAuthDeniedError('invalid socket id')
      const target = typeof channelName === 'string' ? parseChannelName(channelName) : undefined
      if (!target) throw new PusherAuthDeniedError('unknown channel')

      if (target.kind === 'client') {
        // A client's own channel carries what the server sends to that client
        // alone, so no other connection may subscribe to it.
        if (target.clientId !== socketId) {
          throw new PusherAuthDeniedError('channel belongs to another client')
        }
        // Linked only once the subscription is allowed: a refused request
        // leaves no trace in the client → user map.
        if (request.userId) linkClientToUser(socketId, request.userId)
        await runConnectionHandlers(socketId, {
          auth: request.auth ?? {},
          ...(request.headers ? { headers: request.headers } : {}),
          ...(request.userId ? { userId: request.userId } : {}),
        })
        return { auth: signChannelAuth({ key, secret, socketId, channelName }) }
      }

      if (target.type !== channelType) {
        // The server publishes to ONE channel per room; a subscriber on the
        // other type would be authorized and then hear nothing.
        throw new PusherAuthDeniedError(
          `rooms use ${channelType} channels — subscribe to "${roomChannelName(target.room, channelType)}"`,
        )
      }
      const verdict = await evaluateJoinGuards({
        clientId: socketId,
        room: target.room,
        auth: request.auth ?? {},
        ...(request.headers ? { headers: request.headers } : {}),
      })
      if (!verdict.allowed) throw new PusherAuthDeniedError(verdict.reason)
      if (request.userId) linkClientToUser(socketId, request.userId)

      if (target.type === 'presence') {
        // The presence member is the CLIENT, as in every molecule realtime
        // bond: getPresence() and the member events then carry client ids.
        const channelData = JSON.stringify({ user_id: socketId })
        return {
          auth: signChannelAuth({ key, secret, socketId, channelName, channelData }),
          channel_data: channelData,
        }
      }
      return { auth: signChannelAuth({ key, secret, socketId, channelName }) }
    },

    async authenticateUser(request: PusherUserAuthRequest): Promise<PusherUserAuthResponse> {
      const { key, secret } = resolveSigningCredentials()
      const { socketId, userId } = request
      if (!isSocketId(socketId)) throw new PusherAuthDeniedError('invalid socket id')
      if (typeof userId !== 'string' || userId.length === 0) {
        throw new PusherAuthDeniedError('no signed-in user')
      }
      linkClientToUser(socketId, userId)
      const userData = JSON.stringify({
        id: userId,
        ...(request.userInfo ? { user_info: request.userInfo } : {}),
        ...(request.watchlist ? { watchlist: request.watchlist } : {}),
      })
      return { auth: signUserAuth({ key, secret, socketId, userData }), user_data: userData }
    },

    verifyWebhook(rawBody: string | Uint8Array, headers: PusherRequestHeaders): boolean {
      return isSignedWebhook(rawBody, headers)
    },

    async handleWebhook(
      rawBody: string | Uint8Array,
      headers: PusherRequestHeaders,
    ): Promise<PusherWebhook> {
      if (!isSignedWebhook(rawBody, headers)) {
        throw new PusherWebhookError(401, 'Pusher webhook signature does not match')
      }
      const webhook = parseWebhookPayload(
        typeof rawBody === 'string' ? rawBody : Buffer.from(rawBody).toString('utf8'),
      )
      if (webhookMaxAgeMs > 0 && Math.abs(Date.now() - webhook.timeMs) > webhookMaxAgeMs) {
        throw new PusherWebhookError(401, 'Pusher webhook is too old to accept')
      }
      for (const event of webhook.events) dispatchWebhookEvent(event)
      return webhook
    },

    attachHttpServer(server: HttpServer | HttpsServer): void {
      if (!closed) endpoints.attach(server)
    },

    async close(): Promise<void> {
      // Idempotent: a double teardown is a normal shutdown pattern.
      if (closed) return
      closed = true
      endpoints.detach()
      rooms.clear()
      clientUsers.clear()
      userClients.clear()
      messageHandlers.length = 0
      connectionHandlers.length = 0
      disconnectionHandlers.length = 0
      joinGuards.length = 0
    },
  }

  const endpoints = createHttpEndpoints(provider, config)

  return provider
}

/**
 * The Pusher Channels realtime provider with default configuration. Bond it
 * with `setProvider(provider)`; use {@link createProvider} instead to pass
 * `getUserId`, `channelType` or another option.
 */
export const provider: PusherRealtimeProvider = createProvider()
