/**
 * Ably realtime provider types.
 *
 * @module
 */

import type { RealtimeEvent, RealtimeProvider } from '@molecule/api-realtime'

/**
 * An operation an Ably token may perform on one channel. `subscribe` covers
 * messages and presence changes, `presence` lets the client enter the presence
 * set, `publish` lets it send messages straight to every subscriber, `history`
 * lets it page through stored messages, and `*` grants every operation.
 */
export type AblyCapabilityOperation =
  | 'subscribe'
  | 'message-subscribe'
  | 'presence-subscribe'
  | 'publish'
  | 'presence'
  | 'history'
  | 'object-subscribe'
  | 'object-publish'
  | 'annotation-subscribe'
  | 'annotation-publish'
  | 'message-update-own'
  | 'message-update-any'
  | 'message-delete-own'
  | 'message-delete-any'
  | 'push-subscribe'
  | 'channel-metadata'
  | '*'

/**
 * Configuration options for the Ably realtime provider. Every field is
 * optional: with none, the provider reads `ABLY_API_KEY` and `ABLY_BASE_URL`
 * from the environment on each call.
 */
export interface AblyRealtimeConfig {
  /**
   * The Ably API key (`<app ID>.<key ID>:<key secret>`). Takes precedence over
   * `ABLY_API_KEY`. Leave it unset to read the environment on each call.
   */
  apiKey?: string

  /**
   * Origin every request is sent to. Takes precedence over `ABLY_BASE_URL`.
   *
   * @defaultValue 'https://rest.ably.io'
   */
  baseUrl?: string

  /**
   * How long one HTTP request may take before it is aborted, in milliseconds.
   *
   * @defaultValue 30000
   */
  requestTimeoutMs?: number

  /**
   * Prefix of the Ably channel that carries `sendTo()` messages for one
   * client: the channel name is this prefix followed by the client ID. Rooms
   * may not use names under this prefix, so one client can never be granted
   * another client's channel.
   *
   * @defaultValue 'molecule:client:'
   */
  clientChannelPrefix?: string

  /**
   * What a token lets its client do in each room it is granted. Add `publish`
   * only when clients may send messages straight to the other subscribers.
   *
   * @defaultValue ['presence', 'subscribe']
   */
  roomCapability?: AblyCapabilityOperation[]

  /**
   * What a token lets its client do on its own `sendTo()` channel.
   *
   * @defaultValue ['subscribe']
   */
  clientChannelCapability?: AblyCapabilityOperation[]

  /**
   * How long an issued token is valid, in milliseconds. Ably caps a key with
   * revocable tokens at one hour.
   *
   * @defaultValue 3600000
   */
  tokenTtlMs?: number

  /**
   * How many requested rooms one token request may name. Rooms past this
   * count are not granted.
   *
   * @defaultValue 100
   */
  maxTokenRooms?: number
}

/**
 * What to put in a token for one client. Passed to
 * `createTokenRequest()` and `requestToken()`.
 */
export interface AblyTokenOptions {
  /**
   * The identity the token gives its client. Use the signed-in user's ID so
   * `disconnectUser()` reaches the client from every server instance. Decide
   * it on the server: never copy it from the request.
   */
  clientId: string

  /**
   * Room names the client asks to join. Each one is checked by every guard
   * registered with `onJoinRequest`; a room that is denied is left out of the
   * token.
   */
  rooms?: string[]

  /** Passed to the join guards as `auth` (for example the request's query parameters). */
  auth?: Record<string, unknown>

  /** Passed to the join guards as `headers` (the token request's HTTP headers). */
  headers?: Record<string, string | string[] | undefined>

  /** The signed-in user behind this client. Same effect as `associateUser(clientId, userId)`. */
  userId?: string

  /** How long the token is valid, in milliseconds. Overrides the provider's `tokenTtlMs`. */
  ttlMs?: number
}

/**
 * A signed Ably `TokenRequest`. Return it as JSON from the route the browser's
 * Ably SDK calls (`authUrl` or `authCallback`); the SDK exchanges it with Ably
 * for a token. It is valid for about two minutes and can be used once.
 */
export interface AblyTokenRequest {
  /** The API key's public name (`<app ID>.<key ID>`). */
  keyName: string
  /** Requested token lifetime in milliseconds. */
  ttl: number
  /** Canonical JSON text of the granted channels and operations. */
  capability: string
  /** The identity the token gives its client. */
  clientId: string
  /** When the request was signed, in milliseconds since the epoch. */
  timestamp: number
  /** Random single-use value. */
  nonce: string
  /** Base64 HMAC-SHA256 signature of the fields above. */
  mac: string
}

/**
 * An Ably token, as returned by `requestToken()`.
 */
export interface AblyTokenDetails {
  /** The token string the client authenticates with. */
  token: string
  /** The API key's public name the token was issued from. */
  keyName?: string
  /** When the token was issued. */
  issued?: Date
  /** When the token stops working. */
  expires?: Date
  /** Canonical JSON text of the granted channels and operations. */
  capability?: string
  /** The identity the token gives its client. */
  clientId?: string
}

/**
 * Which stored messages `getHistory()` returns.
 */
export interface AblyHistoryOptions {
  /** Only messages received at or after this time (a `Date` or milliseconds since the epoch). */
  start?: Date | number
  /** Only messages received at or before this time (a `Date` or milliseconds since the epoch). */
  end?: Date | number
  /**
   * The most messages to return, from 1 to 1000.
   *
   * @defaultValue 100
   */
  limit?: number
  /**
   * `backwards` returns the newest message first, `forwards` the oldest.
   *
   * @defaultValue 'backwards'
   */
  direction?: 'backwards' | 'forwards'
}

/**
 * One stored message from `getHistory()`.
 */
export interface AblyHistoryMessage extends RealtimeEvent {
  /** The client that published the message. Absent for messages the server published. */
  clientId?: string
  /** The Ably connection that published the message. Absent for messages published over REST. */
  connectionId?: string
  /** When Ably received the message. */
  timestamp?: Date
}

/** What a presence message reports about a member of a channel. */
export type AblyPresenceAction = 'absent' | 'present' | 'enter' | 'leave' | 'update'

/**
 * A message event read from an Ably webhook.
 */
export interface AblyWebhookMessageEvent {
  /** Marks a published message. */
  kind: 'message'
  /** The channel the message was published on. */
  room: string
  /** The client that published it. Absent for messages the server published. */
  clientId?: string
  /** The Ably connection that published it. */
  connectionId?: string
  /** Ably's message ID. */
  id?: string
  /** The message name. */
  event: string
  /** The decoded message payload. */
  data: unknown
  /** When Ably received the message. */
  timestamp?: Date
}

/**
 * A presence event read from an Ably webhook.
 */
export interface AblyWebhookPresenceEvent {
  /** Marks a presence change. */
  kind: 'presence'
  /** The channel whose presence set changed. */
  room: string
  /** The member the change is about. */
  clientId?: string
  /** The member's Ably connection. */
  connectionId?: string
  /** What happened. */
  action: AblyPresenceAction
  /** The decoded data the member attached to its presence. */
  data: unknown
  /** When the change happened. */
  timestamp?: Date
}

/** One event read from an Ably webhook body. */
export type AblyWebhookEvent = AblyWebhookMessageEvent | AblyWebhookPresenceEvent

/**
 * An incoming Ably webhook request, passed to `handleWebhook()`.
 */
export interface AblyWebhookRequest {
  /**
   * The request body EXACTLY as received (a string or the raw bytes). The
   * signature covers these bytes: a body that was parsed and serialized again
   * fails verification.
   */
  rawBody: string | Uint8Array

  /** The request's HTTP headers. `X-Ably-Signature` is read from here. */
  headers: Record<string, string | string[] | undefined>

  /**
   * Accept a request with no `X-Ably-Signature` header. Only for an endpoint
   * nothing but Ably can reach: without a signature anyone who can call the
   * route can inject messages. A signature that is present is always checked.
   *
   * @defaultValue false
   */
  allowUnsigned?: boolean
}

/** Why `handleWebhook()` refused a request. */
export type AblyWebhookRejection = 'missing-signature' | 'invalid-signature' | 'invalid-payload'

/**
 * What `handleWebhook()` did with a request.
 */
export interface AblyWebhookResult {
  /** `false` when the request was refused and nothing was dispatched. Answer `401` or `400`. */
  accepted: boolean
  /** Why the request was refused. */
  reason?: AblyWebhookRejection
  /** Messages passed to the `onMessage` handlers. */
  messages: number
  /** Presence enters and leaves passed to the connection and disconnection handlers. */
  presence: number
  /** Events that were read but not dispatched (see the package notes for which). */
  ignored: number
}

/**
 * The `error` object of an Ably error response.
 */
export interface AblyErrorBody {
  /** Ably's numeric error code (for example `40160` for a missing capability). */
  code?: number
  /** The HTTP status Ably reports for the error. */
  statusCode?: number
  /** Ably's explanation, written for developers. */
  message?: string
  /** Link to Ably's help page for the error code. */
  href?: string
}

/**
 * The parts of an Ably API key.
 */
export interface AblyKey {
  /** The whole key string. */
  key: string
  /** The public part before the colon (`<app ID>.<key ID>`). */
  keyName: string
  /** The private part after the colon. */
  keySecret: string
}

/**
 * One request to the Ably REST API.
 */
export interface AblyRequest {
  /** The provider operation, recorded with failure telemetry. */
  operation: string
  /** HTTP method. */
  method: 'GET' | 'POST'
  /** Path under the base URL, starting with `/`. */
  path: string
  /** Query parameters. `undefined` values are left out. */
  query?: Record<string, string | number | undefined>
  /** JSON request body. */
  body?: unknown
  /** `basic` sends the API key; `none` sends no credentials (a signed token request needs none). */
  auth: 'basic' | 'none'
}

/**
 * A successful Ably REST response.
 */
export interface AblyResponse {
  /** HTTP status. */
  status: number
  /** The parsed JSON body, or `undefined` when the body was empty or not JSON. */
  body: unknown
  /** Absolute URL of the next page of a paginated response. */
  next?: string
}

/**
 * Ably realtime provider: the standard {@link RealtimeProvider} plus token
 * issuing, message history and webhook intake.
 */
export interface AblyRealtimeProvider extends RealtimeProvider {
  /**
   * Registers a guard that decides whether a client may join a room. Guards
   * run when a token is issued, for each name in `rooms`.
   */
  onJoinRequest: NonNullable<RealtimeProvider['onJoinRequest']>

  /** Records that a client ID belongs to a user, for `disconnectUser()`. */
  associateUser: NonNullable<RealtimeProvider['associateUser']>

  /** Revokes every token issued to a client ID, which closes its connections. */
  disconnect: NonNullable<RealtimeProvider['disconnect']>

  /** Revokes the tokens of a user's client IDs, which closes their connections. */
  disconnectUser: NonNullable<RealtimeProvider['disconnectUser']>

  /**
   * Signs a token request for one client without calling Ably. The token it
   * yields can use the client's own `sendTo()` channel, every room the client
   * was added to with `joinRoom()`, and each requested room the join guards
   * allow.
   */
  createTokenRequest(options: AblyTokenOptions): Promise<AblyTokenRequest>

  /**
   * Asks Ably for a token for one client, with the same grants as
   * `createTokenRequest()`. For clients that cannot exchange a token request
   * themselves.
   */
  requestToken(options: AblyTokenOptions): Promise<AblyTokenDetails>

  /** Returns stored messages of a room, newest first by default. */
  getHistory(roomId: string, options?: AblyHistoryOptions): Promise<AblyHistoryMessage[]>

  /**
   * Verifies an Ably webhook request and passes its events to the registered
   * handlers. Never throws for a bad request: check `accepted`.
   */
  handleWebhook(request: AblyWebhookRequest): Promise<AblyWebhookResult>

  /** Returns the name of the Ably channel that carries `sendTo()` messages for a client. */
  clientChannel(clientId: string): string
}
