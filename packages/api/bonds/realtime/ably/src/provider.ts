/**
 * Ably implementation of the molecule RealtimeProvider interface.
 *
 * Ably is a hosted pub/sub service: browsers hold their connection to Ably,
 * not to this server. The server's part is to publish (`broadcast`, `sendTo`),
 * to decide what each client may subscribe to (signed tokens), to read
 * presence and history, and to take in the events Ably forwards by webhook.
 * Everything goes over Ably's REST API with the runtime's `fetch`.
 *
 * - A room is the Ably channel with the same name; a room's `id` IS its name.
 * - `sendTo(clientId, …)` publishes to that client's own channel
 *   (`molecule:client:<clientId>` unless configured otherwise).
 * - `joinRoom()` / `leaveRoom()` keep a list, in this process, of the rooms
 *   the server put each client in. `createTokenRequest()` grants those rooms,
 *   plus each requested room every `onJoinRequest` guard allows.
 * - `handleWebhook()` feeds `onMessage`, `onConnection` and `onDisconnection`.
 *
 * @module
 */

import { randomBytes } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { getLogger } from '@molecule/api-bond'
import type {
  ConnectionHandler,
  DisconnectionHandler,
  JoinGuard,
  JoinRequest,
  MessageHandler,
  PresenceInfo,
  RealtimeSendOptions,
  Room,
  RoomOptions,
} from '@molecule/api-realtime'

import { decodeAblyData, encodeAblyData } from './encoding.js'
import { canonicalAblyCapability, signAblyTokenRequest } from './token.js'
import {
  ablyList,
  ablyRequest,
  isAblyRecord,
  parseAblyJson,
  resolveAblyKey,
  trackAblyOperation,
} from './transport.js'
import type {
  AblyCapabilityOperation,
  AblyHistoryMessage,
  AblyHistoryOptions,
  AblyKey,
  AblyRealtimeConfig,
  AblyRealtimeProvider,
  AblyTokenDetails,
  AblyTokenOptions,
  AblyTokenRequest,
  AblyWebhookRejection,
  AblyWebhookRequest,
  AblyWebhookResult,
} from './types.js'
import {
  ABLY_SIGNATURE_HEADER,
  parseAblyWebhook,
  toAblyPresenceAction,
  verifyAblyWebhookSignature,
} from './webhook.js'

const logger = getLogger()

/** Default prefix of the Ably channel that carries `sendTo()` messages for one client. */
export const ABLY_DEFAULT_CLIENT_CHANNEL_PREFIX = 'molecule:client:'

/** What a token lets its client do in a granted room, unless configured otherwise. */
export const ABLY_DEFAULT_ROOM_CAPABILITY: readonly AblyCapabilityOperation[] = [
  'presence',
  'subscribe',
]

/** What a token lets its client do on its own `sendTo()` channel, unless configured otherwise. */
export const ABLY_DEFAULT_CLIENT_CHANNEL_CAPABILITY: readonly AblyCapabilityOperation[] = [
  'subscribe',
]

/** Default lifetime of an issued token, in milliseconds (one hour). */
export const ABLY_DEFAULT_TOKEN_TTL_MS = 3_600_000

/** Default number of requested rooms one token request may name. */
export const ABLY_DEFAULT_MAX_TOKEN_ROOMS = 100

/** The most items Ably returns in one page. */
const PAGE_LIMIT = 1000

/** The most presence pages `getPresence()` reads (10,000 members). */
const MAX_PRESENCE_PAGES = 10

/** The most targets Ably accepts in one token revocation request. */
const MAX_REVOCATION_TARGETS = 100

/** The most client-to-user links kept in memory; the oldest is dropped past this. */
const MAX_ASSOCIATED_CLIENTS = 10_000

/**
 * The rooms and options the server set up through `createRoom()` / `joinRoom()`.
 */
interface RoomState {
  /** The molecule Room representation. */
  room: Room

  /** Room creation options. */
  options: RoomOptions
}

/**
 * Says why a name cannot be used as a channel in a token, if it cannot. A
 * `*` segment is an Ably wildcard (a token for `chat:*` could read every
 * `chat:` channel), and Ably reserves names starting with `[` for queues and
 * metachannels.
 * @param name - The channel name.
 * @returns The problem, or `undefined` when the name is usable.
 */
const channelNameProblem = (name: unknown): string | undefined => {
  if (typeof name !== 'string' || !name) return 'it must be a non-empty string'
  if (/[\r\n]/.test(name)) return 'it contains a line break'
  if (name.startsWith('[') || name.startsWith(':')) return 'it starts with "[" or ":"'
  if (name.split(':').includes('*')) return 'it has a "*" segment, which Ably reads as a wildcard'
  return undefined
}

/**
 * Says why a value cannot be used as a client ID, if it cannot. Ably reads
 * the client ID `*` as "any identity".
 * @param clientId - The client ID.
 * @returns The problem, or `undefined` when the client ID is usable.
 */
const clientIdProblem = (clientId: unknown): string | undefined => {
  if (typeof clientId !== 'string' || !clientId) return 'it must be a non-empty string'
  if (/[\r\n]/.test(clientId)) return 'it contains a line break'
  if (clientId.split(':').includes('*')) {
    return 'it has a "*" segment, which Ably reads as a wildcard'
  }
  return undefined
}

/**
 * Quotes an untrusted name for a log line or an error message.
 * @param name - The name.
 * @returns The name as a JSON string, cut to 100 characters.
 */
const quote = (name: unknown): string => JSON.stringify(String(name).slice(0, 100))

/**
 * Throws when a room ID cannot name an Ably channel in a request path.
 * @param roomId - The room ID.
 */
const assertRoomId = (roomId: unknown): void => {
  if (typeof roomId !== 'string' || !roomId || /[\r\n]/.test(roomId)) {
    throw new TypeError('A realtime room ID must be a non-empty single-line string.')
  }
}

/**
 * Reads a time option as milliseconds since the epoch.
 * @param name - The option name, for the error message.
 * @param value - A `Date`, a number of milliseconds, or `undefined`.
 * @returns The milliseconds, or `undefined` when no time was given.
 * @throws {TypeError} When the value is an invalid `Date` or not a finite number.
 */
const toMilliseconds = (name: string, value: Date | number | undefined): number | undefined => {
  if (value === undefined) return undefined
  const milliseconds = value instanceof Date ? value.getTime() : value
  if (typeof milliseconds !== 'number' || !Number.isFinite(milliseconds)) {
    throw new TypeError(
      `A history ${name} must be a valid Date or a finite number of milliseconds.`,
    )
  }
  return milliseconds
}

/**
 * Finds a header by name, whatever its case.
 * @param headers - The request headers.
 * @param name - The lower-case header name.
 * @returns The header's (first) value, or `undefined`.
 */
const headerValue = (
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined => {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return Array.isArray(value) ? value[0] : value
  }
  return undefined
}

/**
 * Creates an Ably-backed {@link RealtimeProvider}. Creating it reads no
 * secret and makes no request: the API key and base URL are read on each call.
 *
 * @param config - Ably provider configuration.
 * @returns A `RealtimeProvider` that publishes through Ably's REST API.
 * @throws {TypeError} When `clientChannelPrefix`, `tokenTtlMs` or `maxTokenRooms` is not usable.
 */
export function createProvider(config: AblyRealtimeConfig = {}): AblyRealtimeProvider {
  const clientChannelPrefix = config.clientChannelPrefix ?? ABLY_DEFAULT_CLIENT_CHANNEL_PREFIX
  const prefixProblem = channelNameProblem(clientChannelPrefix)
  if (prefixProblem) {
    throw new TypeError(
      `Invalid clientChannelPrefix ${quote(clientChannelPrefix)}: ${prefixProblem}.`,
    )
  }
  const roomCapability = config.roomCapability ?? ABLY_DEFAULT_ROOM_CAPABILITY
  const clientChannelCapability =
    config.clientChannelCapability ?? ABLY_DEFAULT_CLIENT_CHANNEL_CAPABILITY
  const defaultTtlMs = config.tokenTtlMs ?? ABLY_DEFAULT_TOKEN_TTL_MS
  if (!Number.isInteger(defaultTtlMs) || defaultTtlMs <= 0) {
    throw new TypeError('tokenTtlMs must be a whole number of milliseconds above 0.')
  }
  const maxTokenRooms = config.maxTokenRooms ?? ABLY_DEFAULT_MAX_TOKEN_ROOMS
  if (!Number.isInteger(maxTokenRooms) || maxTokenRooms < 0) {
    throw new TypeError('maxTokenRooms must be a whole number, zero or more.')
  }

  /** Rooms the server set up, keyed by name. */
  const rooms = new Map<string, RoomState>()

  /** Client IDs known to belong to each user. */
  const userClients = new Map<string, Set<string>>()

  /** The user each known client ID belongs to, oldest link first. */
  const clientUsers = new Map<string, string>()

  /** Registered event handlers. */
  const messageHandlers: MessageHandler[] = []
  const connectionHandlers: ConnectionHandler[] = []
  const disconnectionHandlers: DisconnectionHandler[] = []

  /** Registered join guards, run when a token is issued. */
  const joinGuards: JoinGuard[] = []

  /**
   * Says why a name cannot be a room, if it cannot.
   * @param room - The room name.
   * @returns The problem, or `undefined` when the name is usable.
   */
  const roomProblem = (room: unknown): string | undefined => {
    const problem = channelNameProblem(room)
    if (problem) return problem
    return typeof room === 'string' && room.startsWith(clientChannelPrefix)
      ? `names starting with ${quote(clientChannelPrefix)} are kept for sendTo() channels`
      : undefined
  }

  /**
   * Throws when a name cannot be a room.
   * @param room - The room name.
   */
  const assertRoom = (room: unknown): void => {
    const problem = roomProblem(room)
    if (problem) throw new TypeError(`Invalid room ${quote(room)}: ${problem}.`)
  }

  /**
   * Throws when a value cannot be a client ID.
   * @param clientId - The client ID.
   */
  const assertClientId = (clientId: unknown): void => {
    const problem = clientIdProblem(clientId)
    if (problem) throw new TypeError(`Invalid client ID ${quote(clientId)}: ${problem}.`)
  }

  /**
   * Names the Ably channel that carries `sendTo()` messages for a client.
   * @param clientId - The client ID.
   * @returns The channel name.
   */
  const clientChannel = (clientId: string): string => {
    assertClientId(clientId)
    return `${clientChannelPrefix}${clientId}`
  }

  /**
   * Records that a client ID belongs to a user.
   * @param clientId - The client ID.
   * @param userId - The user's ID.
   */
  const linkUser = (clientId: string, userId: string): void => {
    const previous = clientUsers.get(clientId)
    if (previous === userId) return
    if (previous !== undefined) unlinkClient(clientId)
    if (clientUsers.size >= MAX_ASSOCIATED_CLIENTS) {
      const oldest = clientUsers.keys().next().value
      if (oldest !== undefined) unlinkClient(oldest)
    }
    clientUsers.set(clientId, userId)
    const linked = userClients.get(userId) ?? new Set<string>()
    linked.add(clientId)
    userClients.set(userId, linked)
  }

  /**
   * Forgets which user a client ID belongs to.
   * @param clientId - The client ID.
   */
  const unlinkClient = (clientId: string): void => {
    const userId = clientUsers.get(clientId)
    if (userId === undefined) return
    clientUsers.delete(clientId)
    const linked = userClients.get(userId)
    linked?.delete(clientId)
    if (linked?.size === 0) userClients.delete(userId)
  }

  /**
   * Reads the API key, reporting a missing or malformed key as a failure of
   * the given operation.
   * @param operation - The provider operation.
   * @returns The key parts.
   */
  const requireKey = (operation: string): Promise<AblyKey> =>
    trackAblyOperation(operation, async () => resolveAblyKey(config))

  /**
   * Runs one app-registered handler. A handler that throws (or rejects) is
   * logged and does not stop the other handlers.
   * @param kind - The handler kind, for the log line.
   * @param run - Calls the handler.
   * @returns What the handler returned, or `undefined` when it threw.
   */
  const runHandler = async (kind: string, run: () => unknown): Promise<unknown> => {
    try {
      return await run()
    } catch (error) {
      logger.error(`Realtime ${kind} handler threw while handling an Ably webhook`, { error })
      return undefined
    }
  }

  /**
   * Evaluates every registered join guard for a join request. No guards →
   * allow. Multiple guards → ALL must return true (AND). A guard that throws
   * denies the join (the error is logged, never swallowed).
   * @param request - The join request under evaluation.
   * @returns `true` when the client may join the room.
   */
  const isJoinAllowed = async (request: JoinRequest): Promise<boolean> => {
    for (const guard of joinGuards) {
      try {
        if (!(await guard(request))) return false
      } catch (error) {
        logger.warn(
          `Realtime join guard threw for room ${quote(request.room)} (client ${quote(request.clientId)}) — denying join`,
          { error },
        )
        return false
      }
    }
    return true
  }

  /**
   * Picks the requested rooms a token may include: usable names the join
   * guards allow, up to `maxTokenRooms`.
   * @param options - The token options.
   * @returns The granted room names.
   */
  const grantedRooms = async (options: AblyTokenOptions): Promise<string[]> => {
    const requested: unknown[] = [...new Set<unknown>(options.rooms ?? [])]
    if (requested.length > maxTokenRooms) {
      logger.warn(
        `Ably token for client ${quote(options.clientId)} asked for ${requested.length} rooms; ` +
          `only the first ${maxTokenRooms} are considered (maxTokenRooms).`,
      )
    }
    const granted: string[] = []
    for (const room of requested.slice(0, maxTokenRooms)) {
      const problem = roomProblem(room)
      if (typeof room !== 'string' || problem) {
        logger.warn(`Ably token: room ${quote(room)} was not granted: ${problem ?? 'invalid'}.`)
        continue
      }
      const allowed = await isJoinAllowed({
        clientId: options.clientId,
        room,
        auth: options.auth ?? {},
        ...(options.headers ? { headers: options.headers } : {}),
      })
      if (allowed) granted.push(room)
    }
    return granted
  }

  /**
   * Builds and signs the token request for one client.
   * @param operation - The provider operation, for failure telemetry.
   * @param options - The token options.
   * @returns The signed token request.
   */
  const buildTokenRequest = async (
    operation: string,
    options: AblyTokenOptions,
  ): Promise<AblyTokenRequest> => {
    const { clientId } = options
    assertClientId(clientId)
    const ttl = options.ttlMs ?? defaultTtlMs
    if (!Number.isInteger(ttl) || ttl <= 0) {
      throw new TypeError('An Ably token lifetime must be a whole number of milliseconds above 0.')
    }
    const key = await requireKey(operation)

    const capability = new Map<string, readonly AblyCapabilityOperation[]>()
    capability.set(clientChannel(clientId), clientChannelCapability)
    for (const { room } of rooms.values()) {
      if (room.clients.includes(clientId)) capability.set(room.id, roomCapability)
    }
    for (const room of await grantedRooms(options)) capability.set(room, roomCapability)

    const capabilityText = canonicalAblyCapability(capability)
    if (capabilityText === '{}') {
      // Ably gives a token with no capability of its own EVERY capability of
      // the API key, so an empty grant must never be signed.
      throw new Error(
        'Refusing to issue an Ably token that grants nothing: Ably would give it every capability of the API key.',
      )
    }
    if (options.userId) linkUser(clientId, options.userId)

    return signAblyTokenRequest(key, {
      clientId,
      capability: capabilityText,
      ttl,
      timestamp: Date.now(),
      nonce: randomBytes(16).toString('hex'),
    })
  }

  /**
   * Publishes one message on an Ably channel.
   * @param operation - The provider operation, for failure telemetry.
   * @param channel - The channel name.
   * @param event - The event name.
   * @param data - The event payload.
   * @param options - Optional delivery metadata.
   */
  const publish = async (
    operation: string,
    channel: string,
    event: string,
    data: unknown,
    options?: RealtimeSendOptions,
  ): Promise<void> => {
    assertRoomId(channel)
    if (typeof event !== 'string' || !event) {
      throw new TypeError('A realtime event name must be a non-empty string.')
    }
    const message: Record<string, unknown> = { name: event, ...encodeAblyData(data) }
    if (options?.id !== undefined) {
      if (typeof options.id !== 'string' || !options.id || /[\r\n]/.test(options.id)) {
        throw new TypeError('A realtime event ID must be a non-empty single-line string.')
      }
      message.id = options.id
    }
    await ablyRequest(config, {
      operation,
      method: 'POST',
      path: `/channels/${encodeURIComponent(channel)}/messages`,
      body: message,
      auth: 'basic',
    })
  }

  /**
   * Revokes every token issued to the given client IDs.
   * @param operation - The provider operation, for failure telemetry.
   * @param clientIds - The client IDs whose tokens to revoke.
   */
  const revokeTokens = async (operation: string, clientIds: string[]): Promise<void> => {
    const { keyName } = await requireKey(operation)
    const targets = [...new Set(clientIds)].map((clientId) => `clientId:${clientId}`)
    for (let start = 0; start < targets.length; start += MAX_REVOCATION_TARGETS) {
      const response = await ablyRequest(config, {
        operation,
        method: 'POST',
        path: `/keys/${keyName}/revokeTokens`,
        body: { targets: targets.slice(start, start + MAX_REVOCATION_TARGETS) },
        auth: 'basic',
      })
      const { body } = response
      const results: unknown[] = Array.isArray(body)
        ? (body as unknown[])
        : isAblyRecord(body) && Array.isArray(body.results)
          ? (body.results as unknown[])
          : []
      const failed = results.filter((result) => isAblyRecord(result) && result.error)
      if (failed.length > 0) {
        // A revocation Ably did not apply must not look like a disconnect.
        await trackAblyOperation(operation, () =>
          Promise.reject(
            new Error(`Ably did not revoke the tokens of ${failed.length} client(s).`),
          ),
        )
      }
    }
  }

  /**
   * Builds the result of a refused webhook request.
   * @param reason - Why it was refused.
   * @returns The result, with nothing dispatched.
   */
  const refused = (reason: AblyWebhookRejection): AblyWebhookResult => ({
    accepted: false,
    reason,
    messages: 0,
    presence: 0,
    ignored: 0,
  })

  const provider: AblyRealtimeProvider = {
    async createRoom(name: string, options: RoomOptions = {}): Promise<Room> {
      assertRoom(name)
      let state = rooms.get(name)
      if (state) {
        Object.assign(state.options, options)
        if (options.metadata !== undefined) state.room.metadata = options.metadata
      } else {
        state = {
          room: { id: name, name, clients: [], metadata: options.metadata },
          options: { ...options },
        }
        rooms.set(name, state)
      }
      return { ...state.room, clients: [...state.room.clients] }
    },

    async joinRoom(roomId: string, clientId: string): Promise<void> {
      assertRoom(roomId)
      assertClientId(clientId)
      let state = rooms.get(roomId)
      if (!state) {
        // An Ably channel exists as soon as it is used, and another server
        // instance may have created the room, so joining never requires
        // createRoom() on this instance first.
        state = { room: { id: roomId, name: roomId, clients: [] }, options: {} }
        rooms.set(roomId, state)
      }
      if (state.room.clients.includes(clientId)) return
      if (state.options.maxClients && state.room.clients.length >= state.options.maxClients) {
        throw new Error(`Room "${roomId}" is full (max ${String(state.options.maxClients)})`)
      }
      state.room.clients.push(clientId)
    },

    async leaveRoom(roomId: string, clientId: string): Promise<void> {
      const state = rooms.get(roomId)
      if (!state) return
      const index = state.room.clients.indexOf(clientId)
      if (index === -1) return
      state.room.clients.splice(index, 1)
      if (state.room.clients.length === 0 && !state.options.persistent) rooms.delete(roomId)
    },

    async broadcast(
      roomId: string,
      event: string,
      data: unknown,
      options?: RealtimeSendOptions,
    ): Promise<void> {
      await publish('broadcast', roomId, event, data, options)
    },

    async sendTo(
      clientId: string,
      event: string,
      data: unknown,
      options?: RealtimeSendOptions,
    ): Promise<void> {
      await publish('sendTo', clientChannel(clientId), event, data, options)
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
      assertClientId(clientId)
      linkUser(clientId, userId)
    },

    async disconnect(clientId: string): Promise<void> {
      assertClientId(clientId)
      await revokeTokens('disconnect', [clientId])
    },

    async disconnectUser(userId: string): Promise<void> {
      // The user's ID itself is revoked too: tokens issued with
      // `clientId = userId` are then reached from every server instance, not
      // only the one that remembers the link.
      assertClientId(userId)
      await revokeTokens('disconnectUser', [userId, ...(userClients.get(userId) ?? [])])
    },

    async getPresence(roomId: string): Promise<PresenceInfo[]> {
      assertRoomId(roomId)
      const { items, truncated } = await ablyList(
        config,
        {
          operation: 'getPresence',
          method: 'GET',
          path: `/channels/${encodeURIComponent(roomId)}/presence`,
          query: { limit: PAGE_LIMIT },
          auth: 'basic',
        },
        MAX_PRESENCE_PAGES,
      )
      if (truncated) {
        logger.warn(
          `Ably presence for room ${quote(roomId)} has more than ${items.length} entries; the rest were not read.`,
        )
      }

      // One entry per client ID: the same client connected from two tabs is
      // listed by Ably once per connection.
      const members = new Map<string, PresenceInfo>()
      for (const item of items) {
        if (!isAblyRecord(item) || typeof item.clientId !== 'string' || !item.clientId) continue
        const action = toAblyPresenceAction(item.action)
        if (action === 'absent' || action === 'leave') continue
        const joinedAt = typeof item.timestamp === 'number' ? new Date(item.timestamp) : new Date()
        const existing = members.get(item.clientId)
        if (existing) {
          if (joinedAt < existing.joinedAt) existing.joinedAt = joinedAt
          continue
        }
        const { data } = decodeAblyData(item.data, item.encoding)
        const metadata = isAblyRecord(data) ? data : data === undefined ? undefined : { data }
        members.set(item.clientId, {
          clientId: item.clientId,
          joinedAt,
          ...(metadata ? { metadata } : {}),
        })
      }
      return [...members.values()]
    },

    async getRooms(): Promise<Room[]> {
      return [...rooms.values()].map(({ room }) => ({ ...room, clients: [...room.clients] }))
    },

    async createTokenRequest(options: AblyTokenOptions): Promise<AblyTokenRequest> {
      return buildTokenRequest('createTokenRequest', options)
    },

    async requestToken(options: AblyTokenOptions): Promise<AblyTokenDetails> {
      const tokenRequest = await buildTokenRequest('requestToken', options)
      // The signature authenticates the request, so the API key is not sent.
      const { body } = await ablyRequest(config, {
        operation: 'requestToken',
        method: 'POST',
        path: `/keys/${tokenRequest.keyName}/requestToken`,
        body: tokenRequest,
        auth: 'none',
      })
      if (!isAblyRecord(body) || typeof body.token !== 'string' || !body.token) {
        return trackAblyOperation('requestToken', () =>
          Promise.reject(new Error('Ably returned a token response without a token.')),
        )
      }
      return {
        token: body.token,
        ...(typeof body.keyName === 'string' ? { keyName: body.keyName } : {}),
        ...(typeof body.issued === 'number' ? { issued: new Date(body.issued) } : {}),
        ...(typeof body.expires === 'number' ? { expires: new Date(body.expires) } : {}),
        ...(typeof body.capability === 'string' ? { capability: body.capability } : {}),
        ...(typeof body.clientId === 'string' ? { clientId: body.clientId } : {}),
      }
    },

    async getHistory(
      roomId: string,
      options: AblyHistoryOptions = {},
    ): Promise<AblyHistoryMessage[]> {
      assertRoomId(roomId)
      const { limit } = options
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > PAGE_LIMIT)) {
        throw new TypeError(`A history limit must be a whole number from 1 to ${PAGE_LIMIT}.`)
      }
      const start = toMilliseconds('start', options.start)
      const end = toMilliseconds('end', options.end)
      const { items } = await ablyList(
        config,
        {
          operation: 'getHistory',
          method: 'GET',
          path: `/channels/${encodeURIComponent(roomId)}/messages`,
          query: {
            start,
            end,
            limit,
            direction: options.direction,
          },
          auth: 'basic',
        },
        1,
      )
      return items.filter(isAblyRecord).map((item) => ({
        ...(typeof item.id === 'string' ? { id: item.id } : {}),
        event: typeof item.name === 'string' ? item.name : '',
        data: decodeAblyData(item.data, item.encoding).data,
        ...(typeof item.clientId === 'string' ? { clientId: item.clientId } : {}),
        ...(typeof item.connectionId === 'string' ? { connectionId: item.connectionId } : {}),
        ...(typeof item.timestamp === 'number' ? { timestamp: new Date(item.timestamp) } : {}),
      }))
    },

    async handleWebhook(request: AblyWebhookRequest): Promise<AblyWebhookResult> {
      const { keySecret } = await requireKey('handleWebhook')
      const signature = headerValue(request.headers, ABLY_SIGNATURE_HEADER)
      if (signature) {
        if (!verifyAblyWebhookSignature(request.rawBody, signature, keySecret)) {
          return refused('invalid-signature')
        }
      } else if (!request.allowUnsigned) {
        return refused('missing-signature')
      }

      const text =
        typeof request.rawBody === 'string'
          ? request.rawBody
          : Buffer.from(request.rawBody).toString('utf8')
      const events = parseAblyWebhook(parseAblyJson(text))
      if (!events) return refused('invalid-payload')

      const result: AblyWebhookResult = { accepted: true, messages: 0, presence: 0, ignored: 0 }
      for (const event of events) {
        const { clientId, room } = event
        if (!clientId) {
          // No client behind it: a message the server published (this bond's
          // own broadcast() included). Dispatching it would loop.
          result.ignored += 1
        } else if (event.kind === 'message') {
          if (event.event.startsWith('molecule:')) {
            result.ignored += 1
            continue
          }
          for (const handler of messageHandlers) {
            await runHandler('message', () => handler(room, clientId, event.event, event.data))
          }
          result.messages += 1
        } else if (event.action === 'enter') {
          const metadata: Record<string, unknown> = {
            room,
            ...(event.connectionId ? { connectionId: event.connectionId } : {}),
            ...(event.data !== undefined ? { data: event.data } : {}),
          }
          for (const handler of connectionHandlers) {
            const outcome = await runHandler('connection', () => handler(clientId, metadata))
            if (isAblyRecord(outcome) && typeof outcome.userId === 'string' && outcome.userId) {
              linkUser(clientId, outcome.userId)
            }
          }
          result.presence += 1
        } else if (event.action === 'leave') {
          for (const handler of disconnectionHandlers) {
            await runHandler('disconnection', () => handler(clientId, `left ${room}`))
          }
          result.presence += 1
        } else {
          result.ignored += 1
        }
      }
      return result
    },

    clientChannel,

    async close(): Promise<void> {
      rooms.clear()
      userClients.clear()
      clientUsers.clear()
      messageHandlers.length = 0
      connectionHandlers.length = 0
      disconnectionHandlers.length = 0
      joinGuards.length = 0
    },
  }

  return provider
}

/**
 * The Ably realtime provider with default settings. It reads `ABLY_API_KEY`
 * (and the optional `ABLY_BASE_URL`) on each call, so it is safe to import and
 * bond before the secrets are loaded. Use {@link createProvider} for other
 * settings.
 */
export const provider: AblyRealtimeProvider = createProvider()
