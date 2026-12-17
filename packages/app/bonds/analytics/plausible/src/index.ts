/**
 * Plausible Analytics provider for molecule.dev frontend: privacy-first, cookieless page view and
 * event tracking sent straight to Plausible's Events API, with no Plausible script and no
 * dependencies.
 *
 * @example
 * ```typescript
 * import { page, setProvider, track } from '@molecule/app-analytics'
 * import { createProvider } from '@molecule/app-analytics-plausible'
 *
 * // Canonical wiring: read the site domain from Vite env and pass it through options.
 * // `importMetaEnv` stands for Vite's `import.meta.env` — in your app write
 * // `import.meta.env?.VITE_PLAUSIBLE_DOMAIN` directly. Without a domain, skip bonding.
 * const domain = importMetaEnv?.VITE_PLAUSIBLE_DOMAIN as string | undefined
 * const apiHost = importMetaEnv?.VITE_PLAUSIBLE_API_HOST as string | undefined
 * if (domain) {
 *   setProvider(createProvider({ domain, ...(apiHost ? { apiHost } : {}) }))
 * }
 *
 * page({ path: '/pricing' })
 * track({ name: 'Signup', properties: { plan: 'pro' } })
 * track({ name: 'Purchase', properties: { revenue: { currency: 'USD', amount: 49.99 } } })
 * ```
 *
 * @remarks
 * The provider does NOT read env itself: configuration flows in through
 * `createProvider(options)`. The canonical env names are `VITE_PLAUSIBLE_DOMAIN` and
 * `VITE_PLAUSIBLE_API_HOST` (the `VITE_` prefix is required: Vite only embeds `VITE_`-prefixed
 * vars into the client bundle). Do NOT use the API-side twin names (`PLAUSIBLE_DOMAIN`,
 * `PLAUSIBLE_BASE_URL`) in frontend code; those belong to `@molecule/api-analytics-plausible`.
 * The domain is public, not a secret.
 *
 * - **No domain, no events.** `createProvider()` without a `domain` (and the lazy `provider`
 *   export, which cannot receive options) logs ONE console warning naming
 *   `VITE_PLAUSIBLE_DOMAIN` and returns a provider that sends nothing. If events never appear in
 *   Plausible, check the browser console FIRST.
 * - **Localhost is skipped by default**, as Plausible's own script does: events from
 *   `localhost`, `127.*`, `[::1]`, `file://` pages and automated browsers (`navigator.webdriver`)
 *   are not sent, and the first skip logs one console warning. Pass `trackLocalhost: true` to
 *   send them.
 * - **Privacy:** no cookies (`credentials: 'omit'`), no `Referer` header, nothing stored in the
 *   browser. Visitors with Do-Not-Track turned on are skipped unless `respectDoNotTrack: false`.
 *   `optOut` is asked before every event (a consent manager, or Plausible's self-exclusion flag
 *   `PLAUSIBLE_OPT_OUT_KEY` read from your app's storage); if it throws, the event is not sent.
 * - **Scrubbing:** credential-named properties and URL parameters (`token`, `code`, `password`,
 *   `key`, `session`, ...) become `[REDACTED]`, URL userinfo is removed, and the URL fragment is
 *   removed unless `hashMode: true` (set it for `/#/route` apps, or every page is `/`).
 * - **Limits:** Plausible rejects a whole event when one property is over its limits, so
 *   properties are fitted first: nested values become JSON text, values are cut to 2000 bytes,
 *   only the first 30 are kept, and a URL over 2000 bytes loses its query string.
 * - **Revenue goals:** put `revenue: { currency, amount }` (or a numeric `revenue` beside a
 *   `currency` code) in a custom event's properties. The currency must match the goal's.
 * - **Identity:** Plausible counts visitors without identifiers and forbids personal data, so
 *   `identify`, `group` and `reset` send nothing, and top-level properties named `userId`,
 *   `anonymousId` or `email` (any spelling, such as `user_id`) are left out: core auto-tracking
 *   adds `userId` to `auth.login`. `timestamp`, `userId` and `anonymousId` on an event are not
 *   honored.
 * - **Failures never throw:** an ad blocker, being offline or a refused request goes to the
 *   `onError` option, or the first one is logged with `console.warn`. Ad blockers block
 *   `plausible.io`; proxy it through your own origin and pass that as `apiHost` (`/stats`).
 * - `apiHost` may be an origin (`https://plausible.example.com`), a bare host (`https://` is
 *   added), or a same-origin path (`/stats` sends to `/stats/api/event`).
 *
 * @module
 */

export * from './payload.js'
export * from './privacy.js'
export * from './provider.js'
export * from './transport.js'
export * from './types.js'
