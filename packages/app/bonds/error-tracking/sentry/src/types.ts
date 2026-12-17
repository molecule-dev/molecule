/**
 * Sentry error tracking bond types for molecule.dev.
 *
 * @module
 */

import type { ErrorLevel, ErrorUser } from '@molecule/app-error-tracking'

export type {
  ErrorBreadcrumb,
  ErrorContext,
  ErrorLevel,
  ErrorTrackingProvider,
  ErrorUser,
} from '@molecule/app-error-tracking'

/**
 * Options for {@link createProvider}.
 */
export interface SentryOptions {
  /**
   * The project's client DSN, `https://<publicKey>@<host>/<projectId>`
   * (Sentry: Project Settings > Client Keys). Canonical source in a Vite app:
   * `import.meta.env.VITE_SENTRY_DSN`. Without a valid DSN the provider is a
   * no-op that logs one console warning.
   */
  dsn?: string

  /** Release identifier attached to every event (e.g. the app version or git sha). */
  release?: string

  /** Environment name attached to every event (e.g. `'production'`, `'staging'`). */
  environment?: string

  /** Fraction of events to send, from `0` (none) to `1` (all, the default). */
  sampleRate?: number

  /** How many recent breadcrumbs to keep and attach, from `0` to `50` (the default). */
  maxBreadcrumbs?: number

  /** Tags attached to every event, in addition to those set with `setTag()`. */
  tags?: Record<string, string | number | boolean>

  /**
   * Last chance to change or drop an event: return the (possibly modified)
   * event, or `null` to drop it. Credential scrubbing runs AFTER this hook,
   * so the hook cannot re-add a credential to the delivered payload. An event
   * whose hook throws is dropped.
   */
  beforeSend?: (event: SentryEvent) => SentryEvent | null
}

/**
 * A parsed Sentry DSN.
 */
export interface ParsedDsn {
  /** `http` or `https`. */
  protocol: 'http' | 'https'

  /** The public client key (the DSN's user part). */
  publicKey: string

  /** Host name with an optional port, e.g. `o1.ingest.sentry.io` or `sentry.local:9000`. */
  host: string

  /** Path prefix before the project id, `''` for the usual DSN, e.g. `/sentry` behind a proxy. */
  path: string

  /** Numeric project id. */
  projectId: string

  /** Whether the DSN carried a legacy secret key (never sent). */
  hasSecretKey: boolean
}

/**
 * One stack frame in Sentry's format.
 */
export interface SentryStackFrame {
  /** Script URL or path. */
  filename?: string

  /** Function name, `'?'` when unknown. */
  function?: string

  /** 1-based line number. */
  lineno?: number

  /** 1-based column number. */
  colno?: number

  /** Whether the frame belongs to the application rather than a dependency or the runtime. */
  in_app?: boolean
}

/**
 * One exception in Sentry's format.
 */
export interface SentryException {
  /** Error class name, e.g. `'TypeError'`. */
  type: string

  /** Error message. */
  value: string

  /** Frames ordered oldest call first, crashing frame last. */
  stacktrace?: { frames: SentryStackFrame[] }

  /** How the error was caught: `generic` (handled), `onerror` or `onunhandledrejection`. */
  mechanism?: { type: string; handled: boolean }
}

/**
 * One breadcrumb in Sentry's format.
 */
export interface SentryBreadcrumb {
  /** Seconds since the epoch. */
  timestamp: number

  /** Short dotted group name. */
  category?: string

  /** Description of the step. */
  message?: string

  /** Severity. */
  level?: ErrorLevel

  /** Structured details. */
  data?: Record<string, unknown>
}

/**
 * An error event in Sentry's format, as passed to `beforeSend` and delivered
 * in an envelope.
 */
export interface SentryEvent {
  /** 32 lowercase hex characters. */
  event_id: string

  /** Seconds since the epoch. */
  timestamp: number

  /** Always `'javascript'`. */
  platform: 'javascript'

  /** Severity. */
  level: ErrorLevel

  /** The client that produced the event. */
  sdk: { name: string; version: string }

  /** Release identifier. */
  release?: string

  /** Environment name. */
  environment?: string

  /** Message text, for `captureMessage` events. */
  message?: string

  /** Exceptions ordered oldest cause first, the captured error last. */
  exception?: { values: SentryException[] }

  /** Indexed tags. */
  tags?: Record<string, string | number | boolean>

  /** Non-indexed data. */
  extra?: Record<string, unknown>

  /** The user the event belongs to. */
  user?: ErrorUser

  /** Recent breadcrumbs, oldest first. */
  breadcrumbs?: SentryBreadcrumb[]

  /** The route or screen the event happened on. */
  transaction?: string

  /** Structured contexts, e.g. `{ react: { componentStack } }`. */
  contexts?: Record<string, Record<string, unknown>>

  /** The page the event happened on. */
  request?: { url?: string; headers?: Record<string, string> }
}
