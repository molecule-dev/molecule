/**
 * Segment analytics provider for molecule.dev.
 *
 * Sends every `identify()` / `track()` / `page()` / `group()` call to the
 * [Segment](https://segment.com) HTTP Tracking API as one `fetch` request
 * (no vendor SDK), authenticated with the source's write key. `batch()` sends
 * several calls in one `/batch` request. Segment needs a `userId` or an
 * `anonymousId` on every call: server code has no ambient session, so pass one
 * on every `track()` / `page()` and pass `{ userId }` as `group()`'s third
 * argument — a call with neither is sent as `anonymousId: 'anonymous'`, and
 * every such call collapses into one shared Segment user.
 *
 * @example
 * ```typescript
 * import { setProvider, track } from '@molecule/api-analytics'
 * import { createProvider } from '@molecule/api-analytics-segment'
 *
 * // writeKey / baseUrl default to SEGMENT_WRITE_KEY / SEGMENT_BASE_URL, read on every call.
 * const segment = createProvider({ context: { app: { name: 'my-api', version: '1.4.0' } } })
 * setProvider(segment)
 *
 * // Merge the visitor's pre-login history into the user at signup/login.
 * await segment.identify(
 *   { userId: 'u_123', email: 'ada@example.com', name: 'Ada', traits: { plan: 'pro' } },
 *   { anonymousId: 'anon_9f2' },
 * )
 *
 * // Analytics must never fail the request: fire and forget with .catch().
 * track({ name: 'Order Completed', userId: 'u_123', properties: { orderId: 'o_1', total: 42 } }).catch(
 *   (error: unknown) => console.warn('analytics track failed', error),
 * )
 *
 * // Segment's group call needs the user: pass it as the third argument.
 * await segment.group('org_7', { name: 'Acme', plan: 'enterprise' }, { userId: 'u_123' })
 *
 * // Several calls in one request (500 KB at most per request).
 * await segment.batch([
 *   { type: 'track', event: { name: 'Seat Added', userId: 'u_123' } },
 *   { type: 'page', pageView: { userId: 'u_123', name: 'Billing', path: '/billing' } },
 * ])
 * ```
 *
 * @remarks
 * - **Calls are awaited and reject on failure.** Nothing is queued: each call
 *   resolves once Segment accepted the request, and rejects otherwise (the core
 *   propagates that), so every fire-and-forget call site adds `.catch()`. There
 *   is no `flush()` / `reset()`; the core's `flush()` and `reset()` resolve
 *   without doing anything.
 * - **No write key → every call rejects** with a `config.notConfigured` error
 *   (HTTP 503) naming `SEGMENT_WRITE_KEY` — not a silent no-op. The key and
 *   `SEGMENT_BASE_URL` are read on every call, never at import.
 * - **EU workspaces** set `SEGMENT_BASE_URL=https://events.eu1.segmentapis.com/v1`
 *   (or the `baseUrl` option); the default is `https://api.segment.io/v1`.
 *   The base URL includes `/v1`.
 * - **`group()` through the core loses the user.** The core's
 *   `group(groupId, traits)` has no user argument, so it is sent under
 *   `anonymousId: 'anonymous'`. Call `group(groupId, traits, { userId })` on
 *   this provider to attribute it. Segment has no group type; each destination
 *   maps groups itself.
 * - Mapping: `identify` sends `traits` plus `email` / `name`; `track` sends
 *   `event` = `name`, `properties` and `timestamp` (the event's `timestamp`, or
 *   now); `page` sends `name` / `category` at the top level and `url`, `path`,
 *   `referrer`, `name` plus custom properties in `properties`. Every message
 *   gets a fresh `messageId`, `context.library.name` =
 *   `@molecule/api-analytics-segment`, the `context` option merged in, and the
 *   `integrations` option (e.g. `{ All: true, Mixpanel: false }`) when set.
 * - **Size limits are checked before sending:** a message over 32 KB, or a
 *   `batch()` body over 500 KB, rejects with a `RangeError` and sends nothing.
 *   `batch()` never splits a list; send smaller lists. An empty list sends
 *   nothing. A property Segment cannot serialize (a `BigInt`, a circular
 *   reference) rejects with a `TypeError`.
 * - Retries: network errors and timeouts, 408 / 410 / 429 / 460 and every 5xx
 *   except 501 / 505 / 511 are retried (`maxRetries` 2, exponential backoff from
 *   `retryBaseMs` 500 ms, a `Retry-After` honored, each wait at most
 *   `maxRetryDelayMs` 10 s; `timeoutMs` 10 s per attempt). A retried message
 *   keeps its `messageId`, so Segment never counts it twice. A 400 (malformed or
 *   oversized) and other 4xx are final.
 * - A final non-2xx throws `SegmentApiError` (`status`, `code`, `body`); it is
 *   NOT tagged with `statusCode`, so API middleware answers 500 rather than
 *   echoing Segment's status. Every final HTTP or network failure emits
 *   `bond.failure` (bond `analytics-segment`) through `trackBondFailure` — except
 *   when the failing call is that `bond.failure` event itself, so a Segment
 *   outage cannot feed back into more Segment requests.
 * - Segment answers 200 to nearly every well-formed request and processes it
 *   afterwards: a resolved call means Segment accepted it, not that every
 *   destination received it. Check the source's Debugger in Segment.
 * - Never put passwords, tokens or card data in `properties` / `traits`: every
 *   field is forwarded to each connected destination.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './constants.js'
export * from './errors.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
