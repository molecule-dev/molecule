/**
 * Google Analytics 4 analytics provider for molecule.dev frontend, built on Google's gtag.js
 * (loaded from a script tag on first use; no npm dependency).
 *
 * Wire it with `setProvider(createProvider({ measurementId }))`, where `measurementId` is the
 * `G-…` ID of your GA4 web data stream (canonical env: `VITE_GA4_MEASUREMENT_ID`). Bonding the
 * bare `provider` export, or passing no ID or a non-GA4 ID (`UA-…`, `GTM-…`), logs ONE console
 * warning naming VITE_GA4_MEASUREMENT_ID and sends nothing.
 *
 * Event names are rewritten to GA4's rules, so look for the rewritten name in GA4 reports:
 * characters other than letters, digits and `_` become `_` (`auth.login` → `auth_login`), and a
 * name GA4 reserves or that does not start with a letter gets the `custom_` prefix (`error` →
 * `custom_error`). Event names are cut to 40 characters, user property names to 24.
 *
 * Google forbids personal data in GA4: `identify()` never sends `email` or `name`, skips a
 * `userId` that is an email address, and every field named like personal data (`email`,
 * `phone`, `first_name`, `address`, …) is dropped with one console warning. Email addresses
 * inside any value become `[REDACTED]`. Credentials are scrubbed from URLs, including the page
 * URL and referrer gtag.js would otherwise read itself.
 *
 * @example
 * ```typescript
 * import { setProvider, track } from '@molecule/app-analytics'
 * import { createProvider } from '@molecule/app-analytics-ga4'
 *
 * // In a Vite app read the ID from client env: import.meta.env.VITE_GA4_MEASUREMENT_ID
 * const measurementId = 'G-ABC123XYZ9'
 *
 * const ga4 = createProvider({
 *   measurementId,
 *   // Visitors who must opt in: start denied, update once they choose.
 *   consent: {
 *     analytics_storage: 'denied',
 *     ad_storage: 'denied',
 *     ad_user_data: 'denied',
 *     ad_personalization: 'denied',
 *   },
 * })
 * setProvider(ga4)
 *
 * // Arrives in GA4 as "checkout_completed".
 * void track({ name: 'checkout.completed', properties: { value: 49.99, currency: 'USD' } })
 *
 * // After the visitor accepts analytics cookies:
 * void ga4.updateConsent({ analytics_storage: 'granted' })
 * ```
 *
 * @remarks
 * Use `VITE_GA4_MEASUREMENT_ID` in frontend code (Vite only embeds `VITE_`-prefixed variables).
 * `GA4_MEASUREMENT_ID` and `GA4_API_SECRET` belong to the API-side `@molecule/api-analytics-ga4`;
 * the Measurement Protocol API secret must never reach the browser. The measurement ID itself is
 * public and safe to embed.
 *
 * Page views come only from `page()` (molecule's auto-tracking calls it on every route change):
 * automatic page views are off. Each `page_view` carries the previous page as `page_referrer`,
 * as Google's single-page app guide asks. In GA4 → Admin → Data streams → Enhanced
 * measurement, turn off "Page changes based on browser history events": that option sends its
 * own page views on route changes, so with both on a navigation can be counted twice.
 * Other enhanced measurement events (outbound clicks, file downloads, site search, form
 * interactions) are collected by gtag.js straight from the page and never pass through this
 * provider's scrubbing: turn them off if your links or search URLs can carry tokens, and enable
 * the data stream's data redaction for query parameters.
 *
 * gtag.js does not keep `user_id` across page loads: call `identify()` again after each load
 * once the signed-in user is known. `reset()` clears the user ID and the user properties this
 * page set, and starts a new client ID (a new `_ga` cookie value), so the next visitor on a
 * shared device is not linked to the last one. `group(groupId, traits)` sets the user property
 * `company` and sends GA4's recommended `join_group` event with `group_id` and the traits.
 * `flush()` resolves at once: gtag.js sends its batches itself. `timestamp`, `userId` and
 * `anonymousId` on an event are ignored: gtag.js stamps events and attributes them to the
 * identified session.
 *
 * Page URLs and titles are sent as they are apart from credentials and email addresses: a
 * person's name in free text cannot be detected, so keep names out of `document.title`, route
 * paths and `page({ name })`.
 *
 * Values over GA4's limits are cut or dropped by GA4: 25 parameters per event, parameter values
 * up to 100 characters (500 on GA4 360), 25 user properties with values up to 36 characters.
 * Nested objects and arrays are sent as JSON text; an `items` array keeps its ecommerce shape.
 *
 * Consent defaults (`consent` option) are sent before the measurement ID is configured. If the
 * page already defines `window.gtag` with Google's snippet, the provider reuses it and adds no
 * second `js` command; that snippet's own consent defaults must then come before its `config`.
 * A Content Security Policy must allow `www.googletagmanager.com` in `script-src` (or pass the
 * script's `nonce`) and `*.google-analytics.com`, `*.analytics.google.com` and
 * `www.googletagmanager.com` in `connect-src`. Every event carries `send_to`, so two providers
 * with different measurement IDs never receive each other's events. Pass `gtag` to deliver
 * commands through your own function (Partytown, or a page that loads gtag.js itself); the
 * provider then adds no script and no `window.dataLayer`.
 *
 * @module
 */

export * from './constants.js'
export * from './provider.js'
export * from './types.js'
