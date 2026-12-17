/**
 * Console error tracking provider for molecule.dev frontend.
 *
 * A development and test provider for `@molecule/app-error-tracking`: it
 * prints every captured exception and message to the browser console with
 * the trail that led to it (breadcrumbs, user, tags, extra, route, component
 * stack), or, in `'memory'` mode, records the events silently so tests can
 * assert on what the app reported. It sends nothing over the network.
 *
 * @example
 * ```typescript
 * import { installGlobalHandlers, setProvider } from '@molecule/app-error-tracking'
 * import { createProvider } from '@molecule/app-error-tracking-console'
 *
 * // Development: print reports to the console instead of sending them.
 * setProvider(createProvider({ tags: { app: 'web' } }))
 * installGlobalHandlers()
 * ```
 *
 * @example
 * ```typescript
 * // In a test: record reports without printing, then assert on them.
 * import { captureException, setProvider } from '@molecule/app-error-tracking'
 * import { createProvider } from '@molecule/app-error-tracking-console'
 *
 * const tracker = createProvider({ mode: 'memory' })
 * setProvider(tracker)
 *
 * captureException(new Error('payment failed'), { tags: { feature: 'checkout' } })
 *
 * const [event] = tracker.getEvents()
 * // event.error is the Error object; event.tags is { feature: 'checkout' }
 * tracker.clearEvents()
 * ```
 *
 * @remarks
 * - `mode: 'console'` (the default) prints each event with the console
 *   method for its level (`fatal`/`error` -> `console.error`, `warning` ->
 *   `console.warn`, `info` -> `console.info`, `debug` -> `console.debug`):
 *   a line such as `[error-tracking] TypeError: x is undefined`, then the
 *   structured event. The thrown value is printed as-is, so the browser shows
 *   its real, source-mapped stack.
 * - Both modes keep the newest `maxEvents` (default 100) events for
 *   `getEvents()`; `clearEvents()` empties that list. Keep the provider in a
 *   variable to reach them: `getProvider()` returns the generic interface.
 * - `setExtra(key, value)` is specific to this provider; through the core
 *   use per-capture `extra` or the `extra` option instead.
 * - Tags, extra, users and breadcrumbs are copied and credential-scrubbed
 *   when recorded (credential-named keys become `[REDACTED]`), so later
 *   changes to the caller's objects never change a recorded event. The
 *   thrown value itself is kept unchanged.
 * - Uncaught errors are printed by the browser too; with
 *   `installGlobalHandlers()` this provider prints them again with their
 *   breadcrumbs and scope. Cross-origin `Script error.` events carry no
 *   detail and are skipped.
 * - Nothing here throws into app code: a throwing `beforeSend` drops the
 *   event and logs one console warning.
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
