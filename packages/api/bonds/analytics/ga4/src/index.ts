/**
 * Google Analytics 4 analytics provider for molecule.dev.
 *
 * Sends `track()` / `identify()` / `page()` / `group()` calls to a GA4 web
 * stream through the Measurement Protocol, using the runtime's global `fetch`
 * (no SDK). Set `GA4_MEASUREMENT_ID` (starts with `G-`) and `GA4_API_SECRET`.
 * Calls are queued and never wait on the network; every call rejects with a
 * config-missing error while either secret is unset, so keep a `.catch()` on
 * fire-and-forget call sites.
 *
 * **Google answers 204 to every request and silently discards what it does
 * not like** — a wrong API secret, a wrong measurement ID, an invalid event.
 * A resolved `flush()` means "received", not "recorded". Confirm new events in
 * GA4's Realtime report, or run once with `createProvider({ validate: true })`.
 *
 * @example
 * ```typescript
 * import { identify, page, setProvider, track } from '@molecule/api-analytics'
 * import { createProvider } from '@molecule/api-analytics-ga4'
 *
 * // GA4_MEASUREMENT_ID and GA4_API_SECRET are read from the environment.
 * const ga4 = createProvider()
 * setProvider(ga4)
 *
 * await identify({ userId: 'u_123', traits: { plan: 'pro' } })
 * await track({
 *   name: 'order.placed', // sent as `order_placed`
 *   userId: 'u_123',
 *   // The browser's GA client id, when you have it: joins the browser's sessions.
 *   anonymousId: '1234567890.1700000000',
 *   properties: { value: 42, currency: 'USD' },
 * })
 * await page({ userId: 'u_123', url: 'https://example.com/pricing', name: 'Pricing' })
 *
 * // Before process.exit() or a serverless freeze, send what is still queued:
 * await ga4.shutdown()
 * ```
 *
 * @remarks
 * - **Zero dependencies.** Requests go to
 *   `https://www.google-analytics.com/mp/collect?measurement_id=…&api_secret=…`.
 *   Set `GA4_BASE_URL=https://region1.google-analytics.com` to collect in the
 *   EU, or point it at a server-side Tag Manager container; a value that is
 *   not an http(s) URL makes every call reject. Only web streams (a `G-`
 *   measurement ID) are supported, not Firebase app streams.
 * - **Configuration is lazy.** `measurementId` / `apiSecret` / `baseUrl`
 *   options fall back to `GA4_MEASUREMENT_ID` / `GA4_API_SECRET` /
 *   `GA4_BASE_URL`, read on every call — never at import time. `provider` is a
 *   default instance built from the environment on first use;
 *   `createProvider()` makes independent instances, each with its own queue.
 * - **Event names are rewritten to fit GA4.** Only letters, digits and
 *   underscores are allowed, starting with a letter, at most 40 bytes:
 *   `order.placed` → `order_placed`, `Signed Up!` → `Signed_Up`. A reserved
 *   name (`error`, `session_start`, `first_visit`, `screen_view`, …) or one
 *   starting with a digit gets the prefix `event_` (`error` → `event_error`).
 *   Parameter and user property names follow the same rules (prefixes `param_`
 *   and `prop_`; names starting with `ga_`, `google_` or `firebase_` are
 *   reserved too). Use GA4's recommended names (`login`, `sign_up`,
 *   `purchase`, `add_to_cart`, …) where one fits, so its built-in reports fill in.
 * - **Values must be strings, numbers or booleans.** `null`, `undefined`,
 *   `NaN` and `Infinity` are left out; a nested object is flattened
 *   (`{ plan: { name: 'pro' } }` → `plan_name`); an array is sent as JSON
 *   text. The one exception is `items` on ecommerce events: an array of
 *   objects is kept (`item_id`, `item_name`, `price`, `quantity`, …). Strings
 *   are cut to 100 bytes (UTF-8 bytes, not characters; 256 for a page view's
 *   URL, path, title and referrer; pass `maxParamValueLength: 500` on Google
 *   Analytics 360) and an event keeps its first 25 parameters.
 * - **Custom parameters and user properties do not show up in GA4 reports
 *   until you register them** as custom dimensions or metrics (GA4 → Admin →
 *   Custom definitions). They are collected either way.
 * - **`identify()` sets user properties and nothing else.** `traits` become
 *   GA4 user properties (names up to 24 bytes, values up to 36, the first 25);
 *   with no traits nothing is sent. `email` and `name` are NEVER sent:
 *   Google's terms forbid personal data in Analytics, and a property that
 *   receives it can lose its data. Keep emails, names and phone numbers out of
 *   `traits`, `properties` and `userId` as well.
 * - **Who an event belongs to.** `anonymousId` (else `userId`) becomes GA4's
 *   `client_id`, and `userId` is also sent as `user_id`. A value already in
 *   GA4's own format (`123456789.1700000000`, or the whole `_ga` cookie) is
 *   passed through, which is what ties a server event to that browser; any
 *   other id is mapped to a stable `<number>.<number>` (`toGa4ClientId`). A
 *   call with neither id lands on one shared client (`defaultClientId`), so
 *   always pass one. `group()` has no user at all: it records a `join_group`
 *   event with `group_id` on the shared client.
 * - **Sessions.** For an event to count toward a browser session and the
 *   Realtime user count, pass that session's `session_id` and an
 *   `engagement_time_msec` in `properties`. Never make up a `session_id` on
 *   the server: Google then starts a server-only session with no attribution.
 * - **Batching.** Events wait in memory per client and are sent after
 *   `flushIntervalMs` (2 s), at once when 25 are waiting for one client, or
 *   on `flush()` / `shutdown()`; a request never holds more than 25 events or
 *   130 kB, and `concurrency` (5) requests run at a time. Each event carries
 *   the time it was tracked (`timestamp`, else now); Google moves anything
 *   older than 72 hours to 72 hours ago. A pending event keeps the process
 *   alive until it is sent, so a script that ends normally loses nothing —
 *   but `process.exit()` and a serverless freeze do, so `await
 *   provider.shutdown()` first. Past `maxQueueEvents` (10 000) new calls are
 *   dropped and counted. `stats()` returns `queued` / `sent` / `failed` /
 *   `dropped` / `pending`.
 * - **Failures.** A non-2xx answer is a `Ga4ApiError` (`status`, `code`,
 *   `body`), deliberately NOT tagged with `statusCode` / `errorKey`, so the
 *   API middleware returns its generic 500 instead of echoing Google's
 *   status. `flush()` rejects with the first error after trying every
 *   request; `shutdown()` and background flushes never reject. Either way the
 *   failure is counted, warned about at most once a minute (through the
 *   bonded logger, or the `warn` option) and reported with `trackBondFailure`.
 *   A failed request is not retried: Google asks for that, and a resend after
 *   a timeout could record the same events twice. The API secret is removed
 *   from error text (Google's error pages print the request URL back).
 * - **Validation mode.** `createProvider({ validate: true })` sends every
 *   request to Google's validation server (`/debug/mp/collect`) with strict
 *   checks, and `flush()` rejects with a `Ga4ValidationError` listing the
 *   findings. **Nothing is recorded while it is on** — use it in development
 *   and tests only. The validation server does not check the API secret or
 *   the measurement ID.
 * - `getClient()` is the raw client (`send()` / `validate()` one request, no
 *   normalizing or batching); `normalizeGa4EventName()`, `normalizeGa4Params()`,
 *   `normalizeGa4UserProperties()` and `toGa4ClientId()` are exported for
 *   callers that build requests themselves.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './normalize.js'
export * from './provider.js'
export * from './secrets.js'
export * from './transport.js'
export * from './types.js'
