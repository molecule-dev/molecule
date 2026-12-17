/**
 * Sentry error tracking provider for molecule.dev frontend.
 *
 * Reports browser exceptions, messages and breadcrumbs to Sentry with no
 * Sentry SDK dependency: it parses the DSN, builds Sentry events (stack
 * frames, linked `cause` errors, breadcrumbs, user, tags, release,
 * environment) and posts envelopes with `fetch` (`keepalive`), falling back
 * to `navigator.sendBeacon`.
 *
 * @example
 * ```typescript
 * import { installGlobalHandlers, setProvider } from '@molecule/app-error-tracking'
 * import { createProvider } from '@molecule/app-error-tracking-sentry'
 *
 * // `importMetaEnv` stands for Vite's `import.meta.env`; in your app write
 * // `import.meta.env.VITE_SENTRY_DSN` directly. Without a DSN, skip bonding:
 * // every error tracking call then no-ops.
 * const dsn = importMetaEnv?.VITE_SENTRY_DSN as string | undefined
 * if (dsn) {
 *   setProvider(
 *     createProvider({
 *       dsn,
 *       release: importMetaEnv?.VITE_APP_VERSION as string | undefined,
 *       environment: importMetaEnv?.MODE as string | undefined,
 *       sampleRate: 1,
 *     }),
 *   )
 *   installGlobalHandlers()
 * }
 * ```
 *
 * @remarks
 * - Configuration flows in through `createProvider(options)`; the provider
 *   never reads env. The canonical env name is `VITE_SENTRY_DSN` (Vite only
 *   embeds `VITE_`-prefixed vars in the client bundle). Do NOT reuse the API
 *   twin `SENTRY_DSN` in frontend code. The client DSN is a public value,
 *   safe to ship in the bundle; a DSN with a legacy secret key logs a warning
 *   and the secret is never sent.
 * - Without a DSN, or with an invalid one, `createProvider()` logs ONE
 *   console warning and returns a no-op provider. If events never reach
 *   Sentry, check the console first: a rejected event (wrong DSN, domain not
 *   in the project's Allowed Domains) and an unreachable Sentry host (offline,
 *   content blocker) each log one warning too.
 * - Every event is scrubbed right before delivery, after `beforeSend`:
 *   credential-named fields (`authorization`, `cookie`, `password`, `token`,
 *   `secret`, `apiKey`, `session`, ...), card / national-id fields, URL
 *   credentials, `Bearer` tokens, JWTs and card numbers in text are replaced
 *   with `[REDACTED]`, and oversized strings, arrays and objects are cut.
 * - Two identical events in a row are sent once (an error thrown in a loop
 *   or render cycle does not flood Sentry), and Sentry's rate limits pause
 *   sending. Cross-origin `Script error.` events carry no detail and are
 *   dropped.
 * - The returned event id means the request was started, not that Sentry
 *   accepted it. Call `flush()` from `@molecule/app-error-tracking` before a
 *   full-page navigation when a report must not be lost.
 * - Nothing here throws into app code: capture, breadcrumb, user, tag,
 *   handler and flush calls swallow their own failures.
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
