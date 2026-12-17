/**
 * Console error tracking bond types for molecule.dev.
 *
 * @module
 */

import type {
  ErrorBreadcrumb,
  ErrorContext,
  ErrorLevel,
  ErrorTrackingProvider,
  ErrorUser,
} from '@molecule/app-error-tracking'

export type {
  ErrorBreadcrumb,
  ErrorContext,
  ErrorLevel,
  ErrorTrackingProvider,
  ErrorUser,
} from '@molecule/app-error-tracking'

/**
 * Where events go: `'console'` prints each event to the browser console;
 * `'memory'` prints nothing. Both keep the most recent events for
 * `getEvents()`, so a test can assert on what the app reported.
 */
export type ConsoleTrackingMode = 'console' | 'memory'

/**
 * Options for {@link createProvider}.
 */
export interface ConsoleErrorTrackingOptions {
  /** `'console'` (the default) prints events; `'memory'` only records them, for tests. */
  mode?: ConsoleTrackingMode

  /** How many recent events `getEvents()` keeps, from `0` to `1000` (default `100`). */
  maxEvents?: number

  /** How many recent breadcrumbs to keep and attach, from `0` to `100` (default `50`). */
  maxBreadcrumbs?: number

  /** Tags attached to every event, in addition to those set with `setTag()`. */
  tags?: Record<string, string | number | boolean>

  /** Extra data attached to every event, in addition to `setExtra()` and per-capture `extra`. */
  extra?: Record<string, unknown>

  /**
   * Last chance to change or drop an event before it is printed and
   * recorded: return the (possibly modified) event, or `null` to drop it.
   * An event whose hook throws is dropped with one console warning.
   */
  beforeSend?: (event: ConsoleEvent) => ConsoleEvent | null
}

/**
 * A breadcrumb as stored by the provider: the timestamp and level are
 * always filled in.
 */
export interface ConsoleBreadcrumb extends ErrorBreadcrumb {
  /** When it happened, in milliseconds since the epoch. */
  timestamp: number

  /** Severity of the step. */
  level: ErrorLevel
}

/**
 * How an exception was caught.
 */
export interface ConsoleMechanism {
  /** `'generic'` for `captureException`, `'onerror'` / `'onunhandledrejection'` for global handlers. */
  type: 'generic' | 'onerror' | 'onunhandledrejection'

  /** `false` when the error reached a global handler uncaught. */
  handled: boolean
}

/**
 * One reported event, as passed to `beforeSend`, printed, and returned by
 * `getEvents()`.
 */
export interface ConsoleEvent {
  /** 32 lowercase hex characters, returned by the capture call. */
  eventId: string

  /** When the event was captured, in milliseconds since the epoch. */
  timestamp: number

  /** Severity. */
  level: ErrorLevel

  /**
   * The thrown value, unchanged (not copied or scrubbed), so the browser
   * console shows its real, source-mapped stack. Absent for messages and for
   * `window` errors that carry no error object.
   */
  error?: unknown

  /** The message text, for `captureMessage` events and `window` errors without an error object. */
  message?: string

  /** How an exception was caught; absent for messages. */
  mechanism?: ConsoleMechanism

  /** Where a `window` error without an error object happened. */
  location?: { filename: string; lineno?: number; colno?: number }

  /** Scope tags merged with the capture's tags. */
  tags: Record<string, string | number | boolean>

  /** Scope extra data merged with the capture's extra data. */
  extra: Record<string, unknown>

  /** The user the event belongs to. */
  user?: ErrorUser

  /** Recent breadcrumbs, oldest first. */
  breadcrumbs: ConsoleBreadcrumb[]

  /** The route or screen the event happened on. */
  route?: string

  /** A UI framework's component stack. */
  componentStack?: string
}

/**
 * The console provider: the standard error tracking provider plus extra
 * scope and access to the recorded events.
 */
export interface ConsoleErrorTrackingProvider extends ErrorTrackingProvider {
  /**
   * Records an exception; prints it in `'console'` mode.
   *
   * @param error - The thrown value.
   * @param context - Optional per-capture context.
   * @returns The event id, or `undefined` when `beforeSend` dropped the event.
   */
  captureException(error: unknown, context?: ErrorContext): string | undefined

  /**
   * Records a message; prints it in `'console'` mode.
   *
   * @param message - The message text.
   * @param level - Severity, `'info'` by default.
   * @param context - Optional per-capture context.
   * @returns The event id, or `undefined` when `beforeSend` dropped the event.
   */
  captureMessage(message: string, level?: ErrorLevel, context?: ErrorContext): string | undefined

  /**
   * Records a breadcrumb attached to subsequent events.
   *
   * @param breadcrumb - The breadcrumb.
   */
  addBreadcrumb(breadcrumb: ErrorBreadcrumb): void

  /**
   * Sets or clears (`null`) the user of subsequent events.
   *
   * @param user - The user, or `null`.
   */
  setUser(user: ErrorUser | null): void

  /**
   * Sets a tag attached to every subsequent event.
   *
   * @param key - The tag name.
   * @param value - The tag value.
   */
  setTag(key: string, value: string | number | boolean): void

  /**
   * Sets extra data attached to every subsequent event; `undefined` removes the key.
   *
   * @param key - The field name.
   * @param value - The value.
   */
  setExtra(key: string, value: unknown): void

  /**
   * Reports uncaught errors and unhandled promise rejections. Idempotent.
   *
   * @returns A function that removes the listeners.
   */
  installGlobalHandlers(): () => void

  /**
   * Resolves `true`: events are handled synchronously, nothing is queued.
   *
   * @param timeoutMs - Ignored.
   * @returns `true`.
   */
  flush(timeoutMs?: number): Promise<boolean>

  /**
   * The recorded events, oldest first (at most `maxEvents`).
   *
   * @returns A new array of the recorded events.
   */
  getEvents(): ConsoleEvent[]

  /** Forgets the recorded events; breadcrumbs, user, tags and extra are kept. */
  clearEvents(): void
}
