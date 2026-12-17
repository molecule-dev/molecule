/**
 * PostHog error tracking provider for molecule.dev frontend.
 *
 * Reports browser exceptions and messages to PostHog Error Tracking with no
 * PostHog SDK dependency: it builds `$exception` events (an
 * `$exception_list` with parsed stack frames and linked `cause` errors,
 * breadcrumbs, user, tags, extra data, page URL) and posts them to the
 * project's `/capture/` endpoint with `fetch` (`keepalive`), falling back to
 * `navigator.sendBeacon`.
 *
 * @example
 * ```typescript
 * import { installGlobalHandlers, setProvider } from '@molecule/app-error-tracking'
 * import { createProvider } from '@molecule/app-error-tracking-posthog'
 *
 * // `importMetaEnv` stands for Vite's `import.meta.env`; in your app write
 * // `import.meta.env.VITE_POSTHOG_KEY` directly. Without a key, skip bonding:
 * // every error tracking call then no-ops.
 * const apiKey = importMetaEnv?.VITE_POSTHOG_KEY as string | undefined
 * if (apiKey) {
 *   setProvider(
 *     createProvider({
 *       apiKey,
 *       host: importMetaEnv?.VITE_POSTHOG_HOST as string | undefined, // EU: https://eu.i.posthog.com
 *       release: importMetaEnv?.VITE_APP_VERSION as string | undefined,
 *       environment: importMetaEnv?.MODE as string | undefined,
 *     }),
 *   )
 *   installGlobalHandlers()
 * }
 * ```
 *
 * @remarks
 * - Configuration flows in through `createProvider(options)`; the provider
 *   never reads env. The canonical env names are `VITE_POSTHOG_KEY` and
 *   `VITE_POSTHOG_HOST`, the same ones `@molecule/app-analytics-posthog`
 *   uses. The project API key (`phc_...`) is public and safe in the bundle.
 *   A personal API key (`phx_...`) is a secret: it is refused with a warning.
 * - `host` defaults to PostHog Cloud US (`https://us.i.posthog.com`). EU
 *   projects MUST pass `https://eu.i.posthog.com` or events go to the wrong
 *   region and are lost. A same-origin reverse-proxy path (`/ingest`) also
 *   works and avoids content blockers.
 * - Without a key, with a personal key, or with an invalid host,
 *   `createProvider()` logs ONE console warning and returns a no-op
 *   provider. If events never reach PostHog, check the console first: a
 *   rejected event (wrong key) and an unreachable host each log one warning.
 * - Events of a user set with `setUser({ id })` use that id as PostHog's
 *   `distinct_id`, with `email` / `username` as person properties (`$set`).
 *   Without a user id, events use an anonymous id that lives as long as the
 *   page (nothing is stored in the browser) and are sent with
 *   `$process_person_profile: false`, so they create no person profiles.
 * - Tags become top-level event properties (filterable in PostHog); a tag
 *   named like a property the provider sets (`release`, `extra`, `$lib`,
 *   ...) is dropped with one warning. Per-capture `extra` is sent as the
 *   `extra` property, breadcrumbs as `breadcrumbs`, the route as `route`, a
 *   component stack as `component_stack`.
 * - Every event is scrubbed right before delivery, after `beforeSend`:
 *   credential-named fields (`authorization`, `cookie`, `password`, `token`,
 *   `secret`, `apiKey`, `session`, ...), card / national-id fields, URL
 *   credentials, `Bearer` tokens, JWTs and card numbers in text are replaced
 *   with `[REDACTED]`, and oversized strings, arrays and objects are cut.
 * - Frames carry the chunk ids that `posthog-cli sourcemap inject` adds to
 *   the bundle, so PostHog matches uploaded source maps.
 * - Two identical events in a row are sent once, and an HTTP 429 pauses
 *   sending until `Retry-After` passes. Cross-origin `Script error.` events
 *   carry no detail and are dropped.
 * - The returned id (the event's UUID) means the request was started, not
 *   that PostHog accepted it. Call `flush()` from
 *   `@molecule/app-error-tracking` before a full-page navigation when a
 *   report must not be lost.
 * - Nothing here throws into app code: capture, breadcrumb, user, tag,
 *   handler and flush calls swallow their own failures.
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
