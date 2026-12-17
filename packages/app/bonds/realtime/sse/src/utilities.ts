/**
 * Pure helpers for the SSE realtime provider: resolving the endpoint and its
 * handshake query params, parsing event payloads, and reconnect backoff.
 *
 * @module
 */

/**
 * Subscribe query params `@molecule/api-realtime-sse` reads itself instead of
 * passing to join guards as handshake auth: `room` / `rooms` request joins at
 * subscribe time and `lastEventId` is the resume position.
 */
export const RESERVED_QUERY_KEYS: readonly string[] = ['room', 'rooms', 'lastEventId']

/**
 * Where one connection's requests go, resolved once from the `connect()`
 * arguments.
 */
export interface StreamTarget {
  /** The endpoint URL without a query string — the POST target. */
  endpoint: string
  /** Query params of the subscribe (`GET`) request: the handshake auth. */
  params: Array<[string, string]>
  /** A `lastEventId` given in the `connect()` URL's own query, if any. */
  lastEventId: string | undefined
  /** The handshake `token`. The server requires every POST to repeat it. */
  token: string | undefined
}

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 *
 * @param value - The value to test.
 * @returns `true` for an object.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * Serializes one `ConnectionOptions.auth` value as a query param. EventSource
 * cannot send headers or a body, so the handshake travels in the URL.
 *
 * @param key - The auth key (named in the error).
 * @param value - The auth value.
 * @returns The query value, or `undefined` for a `null` / `undefined` value (omitted).
 * @throws {TypeError} If the value is a function or a symbol.
 */
function toQueryValue(key: string, value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value)
  }
  if (typeof value === 'object') return JSON.stringify(value)
  throw new TypeError(
    `@molecule/app-realtime-sse: auth.${key} is a ${typeof value}, which cannot be sent as a query param. ` +
      'Pass a string, number, boolean or plain object.',
  )
}

/**
 * Joins the server base URL and the endpoint path. A base that already ends
 * with the path (the endpoint URL passed whole) is used as it is, so
 * `connect('/sse')` and `connect('/')` reach the same endpoint.
 *
 * @param base - The base URL with no trailing slash (`''` = same origin).
 * @param path - The endpoint path, with its leading slash.
 * @returns The endpoint URL.
 */
function joinEndpoint(base: string, path: string): string {
  if (base === '') return path
  // The character before the match must not be a slash: `https://sse` is a
  // host named "sse", not a URL that already ends with the `/sse` path.
  const endsWithPath = base.endsWith(path) && base.charAt(base.length - path.length - 1) !== '/'
  return endsWithPath ? base : `${base}${path}`
}

/**
 * Resolves the endpoint and handshake params of a connection.
 *
 * - `''` or `'/'` connects same-origin; any other URL is the server's base
 *   URL and `path` is appended (once).
 * - A `ws://` / `wss://` URL (the scheme a websocket bond takes) becomes
 *   `http://` / `https://`, the scheme an event stream uses.
 * - Query params already in the URL are kept as handshake params; `auth`
 *   entries are added and win over a same-named URL param.
 *
 * @param url - The URL passed to `connect()`.
 * @param path - The endpoint path (`SseConfig.path`).
 * @param auth - `ConnectionOptions.auth`.
 * @returns The resolved target.
 * @throws {Error} If `auth` uses a key the server reserves (`room`, `rooms`, `lastEventId`).
 * @throws {TypeError} If an `auth` value cannot be serialized.
 */
export function resolveStreamTarget(
  url: string,
  path: string,
  auth: Record<string, unknown> | undefined,
): StreamTarget {
  const hashIndex = url.indexOf('#')
  const withoutHash = hashIndex === -1 ? url : url.slice(0, hashIndex)
  const queryIndex = withoutHash.indexOf('?')
  const query = queryIndex === -1 ? '' : withoutHash.slice(queryIndex + 1)
  const base = (queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex))
    .trim()
    .replace(/^ws(s?):\/\//i, (_scheme, secure: string) => (secure ? 'https://' : 'http://'))
    .replace(/\/+$/, '')
  const normalizedPath = `/${path.trim().replace(/^\/+|\/+$/g, '')}`

  let params: Array<[string, string]> = []
  let lastEventId: string | undefined
  for (const [key, value] of new URLSearchParams(query)) {
    if (key === 'lastEventId') {
      // The bond owns this param (it changes on every reconnect); a value in
      // the URL only seeds the first subscribe.
      if (value !== '') lastEventId = value
      continue
    }
    params.push([key, value])
  }

  for (const [key, value] of Object.entries(auth ?? {})) {
    if (RESERVED_QUERY_KEYS.includes(key)) {
      throw new Error(
        `@molecule/app-realtime-sse: auth.${key} is not allowed. The server reads the "${key}" query param ` +
          'itself (room joins / resume position) and never passes it to join guards. ' +
          'Join rooms with joinRoom() and rename the auth field.',
      )
    }
    const text = toQueryValue(key, value)
    if (text === undefined) continue
    params = params.filter(([existing]) => existing !== key)
    params.push([key, text])
  }

  let token: string | undefined
  for (const [key, value] of params) {
    // The server keeps the LAST `token` param as the handshake token.
    if (key === 'token') token = value
  }

  return { endpoint: joinEndpoint(base, normalizedPath), params, lastEventId, token }
}

/**
 * Builds the subscribe (`GET`) URL for one stream.
 *
 * @param endpoint - The endpoint URL without a query string.
 * @param params - The handshake query params.
 * @param lastEventId - The resume position, sent as `?lastEventId=` (a new
 *   `EventSource` cannot send the `Last-Event-ID` header itself).
 * @returns The stream URL.
 */
export function buildStreamUrl(
  endpoint: string,
  params: Array<[string, string]>,
  lastEventId: string | undefined,
): string {
  const search = new URLSearchParams(params)
  if (lastEventId !== undefined) search.set('lastEventId', lastEventId)
  const query = search.toString()
  return query === '' ? endpoint : `${endpoint}?${query}`
}

/**
 * Parses a server-sent event's `data:` payload. `@molecule/api-realtime-sse`
 * writes every payload as JSON (`undefined` becomes the bare word
 * `undefined`); a payload that is not JSON — a hand-written endpoint sending
 * plain text — is delivered as the raw string.
 *
 * @param raw - The raw `data:` string.
 * @returns The parsed payload.
 */
export function parseEventData(raw: string): unknown {
  if (raw === 'undefined') return undefined
  try {
    return JSON.parse(raw)
  } catch (_error) {
    // Intentional: not JSON means a plain-text payload, which the handler
    // receives as the string it is. There is nothing to report.
    return raw
  }
}

/**
 * The delay before a reconnect attempt: exponential from `baseDelay`, capped
 * at `maxDelay`, then jittered to between 50% and 100% of that so clients
 * dropped together (a rolling deploy) do not all come back in the same
 * instant.
 *
 * @param attempt - The reconnect attempt number, starting at 1.
 * @param baseDelay - The first attempt's delay in milliseconds.
 * @param maxDelay - The cap in milliseconds.
 * @param random - A number in `[0, 1)` (`Math.random()`).
 * @returns The delay in milliseconds.
 */
export function backoffDelay(
  attempt: number,
  baseDelay: number,
  maxDelay: number,
  random: number,
): number {
  const exponential = Math.min(baseDelay * 2 ** Math.max(attempt - 1, 0), maxDelay)
  return Math.round(exponential / 2 + (random * exponential) / 2)
}
