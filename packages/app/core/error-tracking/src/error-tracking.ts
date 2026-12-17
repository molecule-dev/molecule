/**
 * Error tracking convenience functions.
 *
 * These NEVER throw and never reject:
 *
 * - With no provider bonded they are a silent, documented no-op. Error
 *   tracking is a diagnostic side-channel; an app without a tracker behaves
 *   exactly as if the calls were not there.
 * - When the bonded provider throws, the failure is logged (warn) and
 *   swallowed: a broken reporter must never take down the UI it reports on.
 * - A report made while another report is still running (a logger transport
 *   that forwards warnings to `captureException`, a provider that logs while
 *   it captures) is dropped instead of recursing.
 *
 * Context, messages, breadcrumbs, users and tag values are credential-scrubbed
 * with `snapshotCredentials` from `@molecule/app-logger` before any provider
 * sees them. The thrown value itself is passed through unchanged (providers
 * need the real `Error` to read its stack) and the provider scrubs what it
 * derives from it before delivery.
 *
 * @module
 */

import { getLogger, snapshotCredentials } from '@molecule/app-logger'

import { getProvider } from './provider.js'
import type {
  ErrorBreadcrumb,
  ErrorContext,
  ErrorLevel,
  ErrorTrackingProvider,
  ErrorUser,
} from './types.js'

const logger = getLogger('error-tracking')

/** True while a provider call is running; a nested report is dropped instead of recursing. */
let reporting = false

const noop = (): void => {}

/** Log a provider failure without ever letting the logger itself throw into the caller. */
const reportFailure = (operation: string, error: unknown): void => {
  try {
    logger.warn(`error-tracking: ${operation} failed; the report was not delivered`, { error })
  } catch (_logError) {
    // The logger is broken too; there is nowhere left to report to.
  }
}

/**
 * Run one synchronous provider call with the never-throw and no-recursion
 * guarantees. Returns `fallback` when unbonded, re-entered or failed.
 */
const run = <T>(
  operation: string,
  fallback: T,
  call: (provider: ErrorTrackingProvider) => T,
): T => {
  if (reporting) return fallback
  reporting = true
  try {
    const provider = getProvider()
    return provider ? call(provider) : fallback
  } catch (error) {
    reportFailure(operation, error)
    return fallback
  } finally {
    reporting = false
  }
}

const scrubContext = (context: ErrorContext | undefined): ErrorContext | undefined =>
  context === undefined ? undefined : snapshotCredentials(context)

/**
 * Reports an exception (or any thrown value) to the bonded provider.
 * Silent no-op when unbonded; never throws.
 *
 * @param error - The thrown value.
 * @param context - Optional tags, extra data, user, component stack and route.
 * @returns The event id when the provider queued the event, otherwise `undefined`.
 */
export const captureException = (error: unknown, context?: ErrorContext): string | undefined =>
  run(
    'captureException',
    undefined,
    (provider) => provider.captureException(error, scrubContext(context)) ?? undefined,
  )

/**
 * Reports a standalone message to the bonded provider. Silent no-op when
 * unbonded; never throws.
 *
 * @param message - The message text.
 * @param level - Severity; providers default to `'info'`.
 * @param context - Optional tags, extra data, user, component stack and route.
 * @returns The event id when the provider queued the event, otherwise `undefined`.
 */
export const captureMessage = (
  message: string,
  level?: ErrorLevel,
  context?: ErrorContext,
): string | undefined =>
  run(
    'captureMessage',
    undefined,
    (provider) =>
      provider.captureMessage(snapshotCredentials(message), level, scrubContext(context)) ??
      undefined,
  )

/**
 * Records a breadcrumb attached to subsequent events. No-op when unbonded or
 * when the provider keeps no breadcrumbs; never throws.
 *
 * @param breadcrumb - The breadcrumb to record.
 */
export const addBreadcrumb = (breadcrumb: ErrorBreadcrumb): void =>
  run('addBreadcrumb', undefined, (provider) => {
    provider.addBreadcrumb?.(snapshotCredentials(breadcrumb))
  })

/**
 * Associates subsequent events with a user; pass `null` on logout. No-op when
 * unbonded or when the provider has no user scoping; never throws.
 *
 * @param user - The user, or `null` to clear.
 */
export const setUser = (user: ErrorUser | null): void =>
  run('setUser', undefined, (provider) => {
    provider.setUser?.(user === null ? null : snapshotCredentials(user))
  })

/**
 * Sets a tag attached to every subsequent event. A tag whose name marks a
 * credential (`token`, `sessionId`, ...) is sent as `[REDACTED]`. No-op when
 * unbonded or unsupported; never throws.
 *
 * @param key - The tag name.
 * @param value - The tag value.
 */
export const setTag = (key: string, value: string | number | boolean): void =>
  run('setTag', undefined, (provider) => {
    // Scrub as a one-key record so the redactor classifies the value by its tag name.
    provider.setTag?.(key, snapshotCredentials({ [key]: value })[key])
  })

/**
 * Reports uncaught errors and unhandled promise rejections through the
 * bonded provider. Call once at startup, after `setProvider()`. Returns a
 * no-op cleanup when unbonded or unsupported; never throws, and the returned
 * cleanup never throws either.
 *
 * @returns A function that removes the listeners.
 */
export const installGlobalHandlers = (): (() => void) => {
  const cleanup = run('installGlobalHandlers', noop, (provider) =>
    provider.installGlobalHandlers ? provider.installGlobalHandlers() : noop,
  )
  return (): void => {
    try {
      cleanup()
    } catch (error) {
      reportFailure('installGlobalHandlers cleanup', error)
    }
  }
}

/**
 * Waits for queued events to be delivered, e.g. before a full-page
 * navigation. Resolves `true` when unbonded or when the provider queues
 * nothing; resolves `false` on timeout or provider failure; never rejects.
 *
 * @param timeoutMs - Maximum time to wait.
 * @returns `true` when everything was delivered within the timeout.
 */
export const flush = async (timeoutMs?: number): Promise<boolean> => {
  try {
    const provider = getProvider()
    if (!provider?.flush) return true
    return await provider.flush(timeoutMs)
  } catch (error) {
    reportFailure('flush', error)
    return false
  }
}
