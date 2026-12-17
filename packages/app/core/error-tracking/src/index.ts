/**
 * Frontend error tracking interface for molecule.dev.
 *
 * Provider-agnostic browser crash reporting: bond a provider (e.g.
 * `@molecule/app-error-tracking-sentry`) once at startup, then report through
 * the never-throwing convenience functions from anywhere in the app.
 *
 * @example
 * ```typescript
 * import {
 *   addBreadcrumb,
 *   captureException,
 *   installGlobalHandlers,
 *   setProvider,
 *   setUser,
 * } from '@molecule/app-error-tracking'
 * import { createProvider } from '@molecule/app-error-tracking-sentry'
 *
 * // At startup. The DSN comes from build-time env (in Vite:
 * // import.meta.env.VITE_SENTRY_DSN). Without one, skip bonding and every
 * // call below is a silent no-op.
 * setProvider(createProvider({ dsn: sentryDsn, environment: 'production' }))
 * installGlobalHandlers() // reports uncaught errors + unhandled rejections
 *
 * setUser({ id: user.id })                      // on login
 * addBreadcrumb({ category: 'ui.click', message: 'Checkout' })
 * try {
 *   await submitOrder(order)
 * } catch (error) {
 *   captureException(error, { tags: { feature: 'checkout' }, extra: { orderId: order.id } })
 *   showErrorToast()
 * }
 * setUser(null)                                 // on logout
 * ```
 *
 * @remarks
 * - **Every convenience function never throws and no-ops when unbonded.** Do
 *   NOT wrap them in try/catch; they are safe inside error boundaries, catch
 *   blocks and `window.onerror`. `hasProvider()` is the only signal that
 *   separates "not configured" from "reporting".
 * - `getProvider()` returns `null` when unbonded; prefer the convenience
 *   functions over calling the provider directly.
 * - Context, messages, breadcrumbs, users and tag values are scrubbed of
 *   credentials (`authorization`, `cookie`, `password`, `token`, `secret`,
 *   `apiKey`, URL query credentials) before any provider sees them. Never put
 *   provider-specific (e.g. Sentry) objects in the context.
 * - In a React error boundary pass the component stack:
 *   `captureException(error, { componentStack: info.componentStack })`.
 * - A returned event id means the event was queued, not delivered. Call
 *   `flush()` before a full-page navigation if the report must not be lost.
 *
 * @module
 */

export * from './error-tracking.js'
export * from './provider.js'
export * from './types.js'
