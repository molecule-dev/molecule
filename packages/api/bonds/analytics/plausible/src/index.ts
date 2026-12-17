/**
 * Plausible Analytics provider for molecule.dev.
 *
 * Sends every `track()` and `page()` call as one event to
 * [Plausible](https://plausible.io)'s Events API (`POST /api/event`) with the
 * runtime's global `fetch` — no SDK, no cookies, no user profiles.
 *
 * **Plausible recognises a visitor only by the `User-Agent` and IP address of
 * the request that carries the event, so a server has to pass on the
 * visitor's own.** Wrap request handling in `runWithPlausibleVisitor()` once
 * (see the example) and every event sent inside it carries them. An event
 * sent without them is counted for the server itself and is usually discarded
 * as data-center traffic. Plausible still answers 202, so nothing fails: the
 * provider logs a warning and counts the event in `stats().dropped`.
 *
 * `identify()`, `group()` and `reset()` send nothing, and `userId`,
 * `anonymousId`, `email`, `name` and `timestamp` are never sent: Plausible
 * keeps no user profiles and stamps each event when it arrives.
 *
 * @example
 * ```typescript
 * import { page, setProvider, track } from '@molecule/api-analytics'
 * import { provider, runWithPlausibleVisitor } from '@molecule/api-analytics-plausible'
 *
 * // PLAUSIBLE_DOMAIN=example.com — the site's domain, exactly as it is in Plausible.
 * setProvider(provider)
 *
 * // Once, around request handling. In Express:
 * //   app.use((req, _res, next) =>
 * //     runWithPlausibleVisitor(
 * //       { userAgent: req.get('user-agent'), ip: req.ip, url: req.get('referer') },
 * //       next,
 * //     ),
 * //   )
 * await runWithPlausibleVisitor(
 *   {
 *     userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
 *     ip: '203.0.113.7',
 *     url: 'https://example.com/pricing',
 *   },
 *   async () => {
 *     await page({ path: '/pricing' })
 *     await track({ name: 'Signup', properties: { plan: 'pro' } })
 *     await track({ name: 'Purchase', properties: { revenue: 49.99, currency: 'USD' } })
 *   },
 * )
 * ```
 *
 * @remarks
 * - **Configuration is lazy and env-driven.** `PLAUSIBLE_DOMAIN` (required) is
 *   the site's domain exactly as it is in Plausible (`example.com`; a leading
 *   `https://` and a trailing slash are ignored; comma-separate several
 *   domains to send each event to every one). `PLAUSIBLE_BASE_URL` (optional,
 *   default `https://plausible.io`) points at a self-hosted instance or a
 *   proxy. Both are read on EACH call — never at import time — and
 *   `createProvider({ domain, baseUrl })` overrides them. Without a domain,
 *   `track()` and `page()` reject with a tagged config-missing error (clean
 *   503 / `config.notConfigured`) naming `PLAUSIBLE_DOMAIN`.
 * - **`track()` and `page()` resolve once Plausible has answered and reject on
 *   failure** (missing domain, HTTP error, network failure, or no answer
 *   within `timeoutMs`, 10 s by default). Add `.catch()` at fire-and-forget
 *   call sites so an analytics outage cannot fail a request handler.
 * - **Plausible answers 202 for an event it discards**, marking it only with
 *   an `x-plausible-dropped` response header. The provider counts those in
 *   `stats().dropped` and warns (through `console.warn` or the `warn` option,
 *   at most once a minute for each kind) in two cases: the event carried no
 *   visitor IP address, or Plausible has not recorded a single event yet (a
 *   wrong `PLAUSIBLE_DOMAIN`, or a proxy's IP address passed as the
 *   visitor's). Discarded events cannot be recovered.
 * - **The IP address must be the visitor's, not a proxy's or load balancer's.**
 *   Behind a proxy, use the framework's trusted-proxy setting (Express
 *   `trust proxy`) so `req.ip` is the visitor's. `ip` also accepts an incoming
 *   `X-Forwarded-For` list with the visitor's address first; entries that are
 *   not IP addresses are left out. Plausible prefers a `CF-Connecting-IP`
 *   request header over `X-Forwarded-For`; this bond sends only
 *   `X-Forwarded-For`. The address is held only for the duration of the
 *   `runWithPlausibleVisitor()` call and is sent nowhere else.
 * - **Send conversion events while handling the visitor's own request** (the
 *   request for the thank-you page), not from a payment webhook, queue worker
 *   or scheduled job: those have no visitor, so Plausible credits the event to
 *   a new visitor with no source, or discards it.
 * - **The event URL** is `page({ url })`, else `page({ path })`; any other
 *   event uses the visitor's page (`url` given to `runWithPlausibleVisitor()`),
 *   else the site's root. A path is resolved against the visitor's page, else
 *   against `https://<domain>`. Plausible joins an event to a visit only when
 *   the URL's host is the one the visitor is browsing: set the `siteUrl`
 *   option when the site is served from another host than its Plausible
 *   domain (`https://app.example.com`).
 * - **Event names:** `page()` sends Plausible's `pageview` event. Any other
 *   name is a custom event, and appears in the dashboard only after a goal
 *   with the same name is added in Plausible (Site settings → Goals).
 * - **Properties** are sent as Plausible custom properties, which take scalars
 *   only: strings, numbers and booleans are kept, a `Date` becomes an ISO
 *   string, a `bigint` a string, an object or array its JSON text; `null`,
 *   `undefined`, empty strings and non-finite numbers are left out. Plausible's
 *   limits are applied: the first 30 properties, names up to 300 characters
 *   (longer ones are left out), values cut at 2000 characters. `page()` adds
 *   `page_name` and `page_category` from the page view's `name` and
 *   `category`. Never put personal data in properties.
 * - **Revenue:** `properties: { revenue: 49.99, currency: 'USD' }` or
 *   `properties: { revenue: { amount: 49.99, currency: 'USD' } }` is sent as
 *   the event's revenue (and left out of the custom properties). Plausible
 *   records it only for a goal added with "Enable revenue tracking" (a
 *   Business plan feature); otherwise it keeps the event and silently ignores
 *   the amount.
 * - **API errors surface as `PlausibleApiError`** carrying `status` (HTTP),
 *   `code` (the first request field Plausible rejected) and `body`. They are
 *   deliberately NOT tagged with `statusCode` / `errorKey`, so the API
 *   middleware returns its generic 500 instead of echoing Plausible's status.
 *   Every failure is reported through `trackBondFailure` (bond
 *   `analytics-plausible`, operation `send`) before it is rethrown — except a
 *   failed `bond.failure` event, whose report would come back through this
 *   same provider.
 * - **The Events API takes no API key**, so requests carry no `Authorization`
 *   header and `PLAUSIBLE_DOMAIN` is not a secret.
 * - Nothing is queued or batched (Plausible takes one event per request).
 *   `flush()` waits for the events still being sent and never rejects.
 * - `provider` is the default instance; `createProvider(options)` makes
 *   independent ones (each with its own counters). `sendPlausibleEvent()` is
 *   the client underneath, for the fields the analytics interface has no
 *   place for (`referrer` on a custom event, `interactive: false`).
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './transport.js'
export * from './types.js'
export * from './visitor.js'
