/**
 * Type definitions for the Pusher Channels realtime provider.
 *
 * @module
 */

import type { Server as HttpServer } from 'node:http'
import type { Server as HttpsServer } from 'node:https'

import type { JoinGuard, RealtimeProvider } from '@molecule/api-realtime'

/**
 * Which Pusher channel type carries a room.
 *
 * - `'private'` — any number of subscribers, no member list (`getPresence()`
 *   of such a room throws).
 * - `'presence'` — Pusher tracks the members (`getPresence()` works and
 *   clients receive member events), limited by Pusher to 100 members a room.
 */
export type PusherChannelType = 'private' | 'presence'

/**
 * What a Pusher channel name addresses, as read by `parseChannelName()`.
 */
export type PusherChannelTarget =
  | {
      /** A room channel (`private-room-…` / `presence-room-…`). */
      kind: 'room'
      /** The channel type the name carries. */
      type: PusherChannelType
      /** The decoded room name. */
      room: string
    }
  | {
      /** A client's own channel (`private-client-<socket_id>`). */
      kind: 'client'
      /** The owning client's id (its Pusher `socket_id`). */
      clientId: string
    }

/**
 * HTTP headers as Node (`req.headers`) or a plain object built from a fetch
 * `Headers` (`Object.fromEntries(request.headers)`) exposes them. Names are
 * matched case-insensitively.
 */
export type PusherRequestHeaders = Record<string, string | string[] | undefined>

/**
 * The request behind a call to one of the built-in authorization endpoints,
 * handed to {@link PusherRealtimeConfig.getUserId}.
 */
export interface PusherAuthContext {
  /** The connection's Pusher `socket_id` — the molecule `clientId`. */
  socketId: string

  /**
   * The request's parameters other than `socket_id` / `channel_name`: the
   * query string, the body fields a client added (pusher-js
   * `channelAuthorization.params`), and the `Authorization` header as
   * `authorization` when present.
   */
  auth: Record<string, unknown>

  /** The request's HTTP headers (a cookie session is in `headers.cookie`). */
  headers: PusherRequestHeaders
}

/**
 * Configuration options for the Pusher Channels realtime provider.
 *
 * Credentials are NOT configured here: `PUSHER_APP_ID`, `PUSHER_KEY`,
 * `PUSHER_SECRET`, `PUSHER_CLUSTER` and `PUSHER_BASE_URL` are read from the
 * environment on every call.
 */
export interface PusherRealtimeConfig {
  /**
   * Base path of the endpoints `attachHttpServer()` serves:
   *
   * - `POST {path}/auth` — channel authorization (join guards run here)
   * - `POST {path}/user-auth` — user sign-in (`pusher.signin()`)
   * - `POST {path}/webhook` — Pusher webhooks
   *
   * The default matches the endpoints Pusher's client libraries call when
   * none is configured.
   *
   * @defaultValue '/pusher'
   */
  path?: string

  /**
   * The Pusher channel type rooms are published on. Every client must
   * subscribe with the same type (`roomChannelName(room, type)`); a
   * subscription to the other type is refused.
   *
   * @defaultValue 'private'
   */
  channelType?: PusherChannelType

  /**
   * Resolves the signed-in user behind a request to a built-in endpoint (from
   * a bearer token in `auth`, or a session cookie in `headers.cookie`).
   * Return `undefined` for an anonymous request.
   *
   * REQUIRED for `disconnectUser()` to close anything: Pusher only terminates
   * connections that signed in, and `POST {path}/user-auth` answers `403`
   * until this resolves a user.
   */
  getUserId?: (context: PusherAuthContext) => string | undefined | Promise<string | undefined>

  /**
   * `Access-Control-Allow-Origin` for the two authorization endpoints
   * (browsers call them cross-origin when the app and the API differ in
   * origin). When omitted: `'*'` outside production; in production
   * `process.env.APP_ORIGIN ?? process.env.SITE_ORIGIN` when either is set,
   * else `'*'` with a logged warning.
   *
   * @defaultValue '*' outside production; `APP_ORIGIN`/`SITE_ORIGIN` in production when set
   */
  corsOrigin?: string

  /**
   * How old (or how far in the future) a webhook's `time_ms` may be before it
   * is rejected as a replay, in milliseconds. `0` turns the check off.
   *
   * @defaultValue 600000
   */
  webhookMaxAgeMs?: number
}

/**
 * A client's request to subscribe to a private or presence channel — the
 * `socket_id` and `channel_name` a Pusher client POSTs to the authorization
 * endpoint, plus what the join guards need to decide.
 */
export interface PusherChannelAuthRequest {
  /** `socket_id` from the request body. */
  socketId: string

  /** `channel_name` from the request body. */
  channelName: string

  /** Handshake auth handed to the join guards as `JoinRequest.auth`. `{}` when omitted. */
  auth?: Record<string, unknown>

  /** Request headers handed to the join guards as `JoinRequest.headers`. */
  headers?: PusherRequestHeaders

  /**
   * The signed-in user making the request, when the route already resolved
   * one. Associates the client with the user (as `associateUser()` does).
   */
  userId?: string
}

/**
 * The JSON a Pusher client expects from a successful channel authorization.
 * Send it as the response body unchanged.
 */
export interface PusherChannelAuthResponse {
  /** `<key>:<signature>`. */
  auth: string

  /** The JSON-encoded presence member (presence channels only). */
  channel_data?: string
}

/**
 * A request to sign a connection in as a user (`pusher.signin()`).
 */
export interface PusherUserAuthRequest {
  /** `socket_id` from the request body. */
  socketId: string

  /** The signed-in user's id, as the app resolved it. Never taken from the client. */
  userId: string

  /** Optional public details about the user, shared with presence-channel members. */
  userInfo?: Record<string, unknown>

  /** Optional ids of users whose online status this user may watch (Pusher allows 100). */
  watchlist?: string[]
}

/**
 * The JSON a Pusher client expects from a successful user sign-in. Send it as
 * the response body unchanged.
 */
export interface PusherUserAuthResponse {
  /** `<key>:<signature>`. */
  auth: string

  /** The JSON-encoded user object that was signed. */
  user_data: string
}

/**
 * One event of a verified Pusher webhook, with the channel read back into the
 * room or client it addresses.
 */
export interface PusherWebhookEvent {
  /**
   * Pusher's event name: `channel_occupied`, `channel_vacated`,
   * `member_added`, `member_removed`, `client_event`, `cache_miss` or
   * `subscription_count`.
   */
  name: string

  /** The Pusher channel the event is about. */
  channel?: string

  /** The room, when `channel` is one of this bond's room channels. */
  room?: string

  /**
   * The client the event is about: the sender of a `client_event`, or the
   * owner of a client channel that was occupied / vacated.
   */
  clientId?: string

  /** The presence member (`user_id`) of a `member_added` / `member_removed` / presence `client_event`. */
  userId?: string

  /** The client event's name exactly as the client sent it (with its `client-` prefix). */
  event?: string

  /** The client event's payload, JSON-parsed when it is JSON. */
  data?: unknown

  /** The channel's subscriber count, for `subscription_count`. */
  subscriptionCount?: number
}

/**
 * A verified Pusher webhook.
 */
export interface PusherWebhook {
  /** When Pusher created the webhook (Unix time in milliseconds). */
  timeMs: number

  /** The webhook's events, in order (several when batch webhooks are on). */
  events: PusherWebhookEvent[]
}

/**
 * The inputs of a REST request signature.
 */
export interface PusherSignedRequest {
  /** The HTTP method, uppercase. */
  method: 'GET' | 'POST'

  /** The request path as sent, e.g. `/apps/123/events`. */
  path: string

  /** The app key (`auth_key`). */
  key: string

  /** The app secret the signature is made with. */
  secret: string

  /** The exact body text, when the request has one. */
  body?: string

  /** Extra query parameters, signed with the rest. */
  params?: Record<string, string>

  /** `auth_timestamp`: seconds since the Unix epoch (Pusher accepts ±600 s). */
  timestampSeconds: number
}

/**
 * One call to the Pusher HTTP API, relative to the app (`/apps/<app id>` is
 * prepended by the client).
 */
export interface PusherApiRequest {
  /** What the bond is doing, for failure telemetry (`'broadcast'`, `'getPresence'`, …). */
  operation: string

  /** The HTTP method. */
  method: 'GET' | 'POST'

  /** The path below the app, e.g. `/events`. */
  path: string

  /** Query parameters. */
  params?: Record<string, string>

  /** A JSON-serializable request body. */
  body?: unknown
}

/**
 * The narrow HTTP client this bond uses to reach Pusher.
 */
export interface PusherClient {
  /**
   * Sends one signed request to the Pusher HTTP API.
   * @returns The parsed JSON response body (`undefined` when the body is empty or not JSON).
   */
  request(request: PusherApiRequest): Promise<unknown>
}

/**
 * Pusher Channels realtime provider: the standard {@link RealtimeProvider}
 * plus the three things a hosted transport needs from the app's own server —
 * signing channel subscriptions, signing user sign-ins and receiving webhooks.
 */
export interface PusherRealtimeProvider extends RealtimeProvider {
  /**
   * Registers a join guard. Guards run inside {@link authenticateChannel} for
   * every room subscription.
   */
  onJoinRequest(guard: JoinGuard): void

  /**
   * Remembers which user a client belongs to, so `disconnectUser()` also
   * removes that client from managed rooms.
   */
  associateUser(clientId: string, userId: string): void

  /**
   * Terminates every connection that signed in to Pusher as `userId` and
   * removes the user's clients from managed rooms. Pusher has no reason
   * field, so `reason` is not transmitted.
   */
  disconnectUser(userId: string, reason?: string): Promise<void>

  /**
   * Serves `POST {path}/auth`, `{path}/user-auth` and `{path}/webhook` on the
   * API's HTTP(S) server. Binds no port; every other request still reaches
   * the server's own handlers.
   */
  attachHttpServer(server: HttpServer | HttpsServer): void

  /**
   * Decides a channel subscription and signs it. A room channel is put to the
   * join guards; a client's own channel is allowed for that client only (and
   * runs the `onConnection` handlers); any other channel is refused.
   *
   * @returns The body to send back to the Pusher client.
   * @throws {PusherAuthDeniedError} (tagged `statusCode: 403`) when the subscription is refused.
   */
  authenticateChannel(request: PusherChannelAuthRequest): Promise<PusherChannelAuthResponse>

  /**
   * Signs a connection in as a user, which is what lets `disconnectUser()`
   * terminate it.
   *
   * @returns The body to send back to the Pusher client.
   * @throws {PusherAuthDeniedError} (tagged `statusCode: 403`) when the socket id or user id is malformed.
   */
  authenticateUser(request: PusherUserAuthRequest): Promise<PusherUserAuthResponse>

  /**
   * Checks a webhook's `X-Pusher-Key` and `X-Pusher-Signature` against the
   * raw request body.
   *
   * @returns `true` when the webhook was signed with this app's secret.
   */
  verifyWebhook(rawBody: string | Uint8Array, headers: PusherRequestHeaders): boolean

  /**
   * Verifies a webhook and dispatches it: a `client_event` on a room channel
   * reaches the `onMessage` handlers, and a vacated client channel reaches
   * the `onDisconnection` handlers.
   *
   * @returns The verified webhook, for events the app handles itself.
   * @throws {PusherWebhookError} (tagged `statusCode: 401` or `400`) when the webhook is not accepted.
   */
  handleWebhook(rawBody: string | Uint8Array, headers: PusherRequestHeaders): Promise<PusherWebhook>
}
