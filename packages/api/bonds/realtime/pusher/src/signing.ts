/**
 * Pusher Channels signatures, built on `node:crypto` only.
 *
 * - REST requests: `auth_signature` = HMAC-SHA256 hex of
 *   `METHOD\nPATH\nSORTED_QUERY` (plus the hex MD5 of a non-empty body as
 *   `body_md5`).
 * - Channel authorization: `<key>:` + HMAC-SHA256 hex of
 *   `<socket_id>:<channel_name>[:<channel_data>]`.
 * - User authentication: `<key>:` + HMAC-SHA256 hex of
 *   `<socket_id>::user::<user_data>`.
 * - Webhooks: `X-Pusher-Signature` = HMAC-SHA256 hex of the raw request body.
 *
 * @see https://pusher.com/docs/channels/library_auth_reference/rest-api/
 * @see https://pusher.com/docs/channels/library_auth_reference/auth-signatures/
 *
 * @module
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

import type { PusherSignedRequest } from './types.js'

/** The REST authentication version Pusher currently accepts. */
const AUTH_VERSION = '1.0'

/**
 * Hex MD5 of a request body, sent as `body_md5`.
 *
 * @param body - The exact body text that goes on the wire.
 * @returns The lowercase hex digest.
 */
export const md5Hex = (body: string): string => createHash('md5').update(body, 'utf8').digest('hex')

/**
 * HMAC-SHA256 hex digest, the primitive behind every Pusher signature.
 *
 * @param secret - The app secret.
 * @param payload - The text (or raw bytes) to sign.
 * @returns The lowercase hex digest.
 */
export const hmacSha256Hex = (secret: string, payload: string | Uint8Array): string =>
  createHmac('sha256', secret).update(payload).digest('hex')

/**
 * Builds the signed query string of a REST request: the caller's parameters
 * plus `auth_key`, `auth_timestamp`, `auth_version`, `body_md5` (for a
 * non-empty body) and the `auth_signature` over all of them.
 *
 * @param request - Method, path, credentials, body and extra query parameters.
 * @returns The query string (no leading `?`), ready to append to the request URL.
 */
export const signRequestQuery = (request: PusherSignedRequest): string => {
  const params: Record<string, string> = {
    ...request.params,
    auth_key: request.key,
    auth_timestamp: String(request.timestampSeconds),
    auth_version: AUTH_VERSION,
  }
  if (request.body) params.body_md5 = md5Hex(request.body)

  const entries = Object.entries(params)
    .map(([name, value]): [string, string] => [name.toLowerCase(), value])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  // Pusher signs the UNESCAPED query: sorted keys, `key=value` joined by `&`.
  const unescaped = entries.map(([name, value]) => `${name}=${value}`).join('&')
  const signature = hmacSha256Hex(
    request.secret,
    `${request.method}\n${request.path}\n${unescaped}`,
  )
  const escaped = entries
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .join('&')
  return `${escaped}&auth_signature=${signature}`
}

/**
 * Signs a private or presence channel subscription.
 *
 * @param args - The credentials and the subscription being authorized.
 * @param args.key - The app key.
 * @param args.secret - The app secret.
 * @param args.socketId - The subscribing connection's `socket_id`.
 * @param args.channelName - The channel being subscribed to.
 * @param args.channelData - The JSON-encoded presence member, for presence channels only.
 * @returns The `auth` string (`<key>:<signature>`).
 */
export const signChannelAuth = (args: {
  key: string
  secret: string
  socketId: string
  channelName: string
  channelData?: string
}): string => {
  const payload =
    args.channelData === undefined
      ? `${args.socketId}:${args.channelName}`
      : `${args.socketId}:${args.channelName}:${args.channelData}`
  return `${args.key}:${hmacSha256Hex(args.secret, payload)}`
}

/**
 * Signs a user sign-in (`pusher.signin()`).
 *
 * @param args - The credentials and the user being signed in.
 * @param args.key - The app key.
 * @param args.secret - The app secret.
 * @param args.socketId - The connection's `socket_id`.
 * @param args.userData - The JSON-encoded user object; the response must carry this exact string.
 * @returns The `auth` string (`<key>:<signature>`).
 */
export const signUserAuth = (args: {
  key: string
  secret: string
  socketId: string
  userData: string
}): string =>
  `${args.key}:${hmacSha256Hex(args.secret, `${args.socketId}::user::${args.userData}`)}`

/**
 * Checks a webhook's `X-Pusher-Signature` against its raw body in constant time.
 *
 * @param args - The secret, the body exactly as received, and the header value.
 * @param args.secret - The app secret.
 * @param args.rawBody - The request body EXACTLY as received (not re-serialized JSON).
 * @param args.signature - The `X-Pusher-Signature` header value.
 * @returns `true` when the signature matches.
 */
export const verifyWebhookSignature = (args: {
  secret: string
  rawBody: string | Uint8Array
  signature: string
}): boolean => {
  const expected = Buffer.from(hmacSha256Hex(args.secret, args.rawBody), 'utf8')
  const actual = Buffer.from(args.signature.trim().toLowerCase(), 'utf8')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}
