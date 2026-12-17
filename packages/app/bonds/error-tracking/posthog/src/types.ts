/**
 * PostHog error tracking bond types for molecule.dev.
 *
 * @module
 */

import type { ErrorLevel } from '@molecule/app-error-tracking'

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
export interface PostHogOptions {
  /**
   * The project API key, `phc_...` (PostHog: Project Settings > Project API
   * key). A public value, safe in the bundle. Canonical source in a Vite app:
   * `import.meta.env.VITE_POSTHOG_KEY`. Without one the provider is a no-op
   * that logs one console warning.
   */
  apiKey?: string

  /**
   * The ingestion host: `https://us.i.posthog.com` (the default, PostHog
   * Cloud US), `https://eu.i.posthog.com` (EU projects MUST set this), a
   * self-hosted URL, or a same-origin reverse-proxy path such as `/ingest`.
   * Canonical source: `import.meta.env.VITE_POSTHOG_HOST`.
   */
  host?: string

  /** Release identifier sent as the `release` property (e.g. the app version or git sha). */
  release?: string

  /** Environment name sent as the `environment` property (e.g. `'production'`). */
  environment?: string

  /** Fraction of events to send, from `0` (none) to `1` (all, the default). */
  sampleRate?: number

  /** How many recent breadcrumbs to keep and attach, from `0` to `100` (default `50`). */
  maxBreadcrumbs?: number

  /** Tags sent as top-level event properties, in addition to those set with `setTag()`. */
  tags?: Record<string, string | number | boolean>

  /**
   * Last chance to change or drop an event: return the (possibly modified)
   * event, or `null` to drop it. Credential scrubbing runs AFTER this hook,
   * so the hook cannot re-add a credential to the delivered payload. An event
   * whose hook throws is dropped with one console warning.
   */
  beforeSend?: (event: PostHogExceptionEvent) => PostHogExceptionEvent | null
}

/**
 * One stack frame in PostHog's raw frame format.
 */
export interface PostHogStackFrame {
  /** Always `'web:javascript'`. */
  platform: 'web:javascript'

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

  /** The id `posthog-cli sourcemap inject` gave the bundle chunk, matching uploaded source maps. */
  chunk_id?: string
}

/**
 * How an exception was caught, in PostHog's format.
 */
export interface PostHogMechanism {
  /**
   * `generic` (handled), `onerror` / `onunhandledrejection` (global handlers),
   * or `chained` for an error's `cause`.
   */
  type: string

  /** Whether the app caught the error. Absent on chained causes. */
  handled?: boolean

  /** `true` when the entry was built from a non-Error value or a message, not a real `Error`. */
  synthetic: boolean

  /** Position of the entry in `$exception_list`. */
  exception_id: number

  /** On a chained cause: the `exception_id` of the error it caused. */
  parent_id?: number

  /** On a chained cause: always `'cause'`. */
  source?: string
}

/**
 * One exception in PostHog's `$exception_list` format.
 */
export interface PostHogException {
  /** Error class name, e.g. `'TypeError'`. */
  type: string

  /** Error message. */
  value: string

  /** How the error was caught. */
  mechanism: PostHogMechanism

  /** Frames ordered oldest call first, crashing frame last. */
  stacktrace?: { type: 'raw'; frames: PostHogStackFrame[] }
}

/**
 * One breadcrumb as sent in the `breadcrumbs` event property.
 */
export interface PostHogBreadcrumb {
  /** ISO 8601 time. */
  timestamp: string

  /** Short dotted group name. */
  category?: string

  /** Description of the step. */
  message?: string

  /** Severity. */
  level: ErrorLevel

  /** Structured details. */
  data?: Record<string, unknown>
}

/**
 * The event properties of a `$exception` capture.
 */
export interface PostHogExceptionProperties {
  /** The captured error first, then its `cause` chain. */
  $exception_list: PostHogException[]

  /** Severity. */
  $exception_level: ErrorLevel

  /** The client that produced the event. */
  $lib: string

  /** The client version. */
  $lib_version: string

  /** `false` for events with no identified user: PostHog records them without a person profile. */
  $process_person_profile?: false

  /** Person properties (`email`, `username`) of an identified user. */
  $set?: { email?: string; username?: string }

  /**
   * Every other property: the page (`$current_url`, `$host`, `$pathname`,
   * `$raw_user_agent`), tags, `extra`, `breadcrumbs`, `route`,
   * `component_stack`, `release` and `environment`.
   */
  [property: string]: unknown
}

/**
 * A `$exception` event, as passed to `beforeSend` and posted to PostHog's
 * `/capture/` endpoint (with the project API key added).
 */
export interface PostHogExceptionEvent {
  /** Always `'$exception'`. */
  event: '$exception'

  /** A random UUID, also returned by the capture call. */
  uuid: string

  /** The identified user's id, or an anonymous id that lives as long as the page. */
  distinct_id: string

  /** ISO 8601 capture time. */
  timestamp: string

  /** Event properties. */
  properties: PostHogExceptionProperties
}
