/**
 * Frontend error tracking core types for molecule.dev.
 *
 * Provider-agnostic contract for browser error tracking / crash reporting
 * bonds (Sentry, console, ...). Nothing provider-specific leaks into these
 * types, so swapping the bonded provider never changes application code.
 *
 * @module
 */

/**
 * Severity level of a captured exception, message or breadcrumb.
 */
export type ErrorLevel = 'fatal' | 'error' | 'warning' | 'info' | 'debug'

/**
 * One step of the trail that led up to an error (a click, a navigation, a
 * failed request). Providers keep a bounded buffer of the most recent ones
 * and attach them to the next captured event.
 */
export interface ErrorBreadcrumb {
  /** When it happened, in milliseconds since the epoch (`Date.now()`). Defaults to now. */
  timestamp?: number

  /** Short dotted group name, e.g. `'ui.click'`, `'navigation'`, `'http'`. */
  category?: string

  /** Human-readable description of the step. */
  message?: string

  /** Severity of the step. Defaults to `'info'`. */
  level?: ErrorLevel

  /** Structured details. Credential-named keys are redacted before delivery. */
  data?: Record<string, unknown>
}

/**
 * The signed-in user an event belongs to.
 */
export interface ErrorUser {
  /** Application-level user id. */
  id?: string

  /** The user's email address. Only sent when the app sets it. */
  email?: string

  /** The user's username / display handle. */
  username?: string
}

/**
 * Per-capture context attached to one exception or message.
 */
export interface ErrorContext {
  /** Short, indexable key/value pairs (e.g. `{ feature: 'checkout' }`). */
  tags?: Record<string, string | number | boolean>

  /** Arbitrary non-indexed structured data. Credential-named keys are redacted. */
  extra?: Record<string, unknown>

  /** The user for this event only; overrides the user set with `setUser()`. */
  user?: ErrorUser

  /** A UI framework's component stack (e.g. React's `errorInfo.componentStack`). */
  componentStack?: string

  /** The route or screen the error happened on (e.g. `'/orders/:id'`). */
  route?: string
}

/**
 * Error tracking provider interface. Every browser error tracking bond
 * implements this. Application code calls the never-throwing convenience
 * functions of `@molecule/app-error-tracking`, not the provider directly.
 */
export interface ErrorTrackingProvider {
  /**
   * Reports an exception (or any thrown value).
   *
   * @param error - The thrown value.
   * @param context - Optional per-capture context.
   * @returns The event id when the event was queued for delivery, otherwise `undefined`.
   */
  captureException(error: unknown, context?: ErrorContext): string | void

  /**
   * Reports a standalone message.
   *
   * @param message - The message text.
   * @param level - Severity; providers default to `'info'`.
   * @param context - Optional per-capture context.
   * @returns The event id when the event was queued for delivery, otherwise `undefined`.
   */
  captureMessage(message: string, level?: ErrorLevel, context?: ErrorContext): string | void

  /**
   * Records a breadcrumb that is attached to subsequent events.
   *
   * @param breadcrumb - The breadcrumb to record.
   */
  addBreadcrumb?(breadcrumb: ErrorBreadcrumb): void

  /**
   * Associates subsequent events with a user; `null` clears it (call on logout).
   *
   * @param user - The user, or `null`.
   */
  setUser?(user: ErrorUser | null): void

  /**
   * Sets a tag attached to every subsequent event.
   *
   * @param key - The tag name.
   * @param value - The tag value.
   */
  setTag?(key: string, value: string | number | boolean): void

  /**
   * Attaches `window` `error` and `unhandledrejection` listeners that report
   * uncaught errors. Calling it again while installed must not attach a
   * second set of listeners.
   *
   * @returns A function that removes the listeners.
   */
  installGlobalHandlers?(): () => void

  /**
   * Waits for queued events to be delivered.
   *
   * @param timeoutMs - Maximum time to wait.
   * @returns `true` when everything was delivered within the timeout.
   */
  flush?(timeoutMs?: number): Promise<boolean>
}
