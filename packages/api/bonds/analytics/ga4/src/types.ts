/**
 * Types for the Google Analytics 4 analytics provider and its Measurement
 * Protocol client. Wire types use the protocol's own snake_case field names.
 *
 * @module
 */

import type { AnalyticsProvider } from '@molecule/api-analytics'

/**
 * A value GA4 accepts for an event parameter or a user property: a string, a
 * finite number or a boolean. Objects, arrays and `null` are refused.
 */
export type Ga4Value = string | number | boolean

/** One entry of an ecommerce event's `items` parameter (`item_id`, `item_name`, `price`, …). */
export type Ga4Item = Record<string, Ga4Value>

/**
 * An event's parameters. Every value is a {@link Ga4Value}, except `items`,
 * the one array GA4 accepts (the products of an ecommerce event).
 */
export type Ga4EventParams = Record<string, Ga4Value | Ga4Item[]>

/** One event of a Measurement Protocol request. */
export interface Ga4Event {
  /** Event name: at most 40 characters, letters, digits and underscores, starting with a letter. */
  name: string
  /** Event parameters (at most 25). */
  params?: Ga4EventParams
  /** When the event happened, in MICROseconds since the Unix epoch. GA4 keeps at most 72 hours of backdating. */
  timestamp_micros?: number
}

/** A request's user properties, each wrapped the way the protocol expects: `{ plan: { value: 'pro' } }`. */
export type Ga4UserProperties = Record<string, { value: Ga4Value }>

/**
 * The JSON body of one Measurement Protocol request: one web client, an
 * optional signed-in user, and up to 25 events and 25 user properties.
 */
export interface Ga4CollectRequest {
  /** The web client the events belong to, as `<number>.<number>` or the full `_ga` cookie value. */
  client_id: string
  /** The signed-in user (GA4's User-ID). Must not be an email address or other personal data. */
  user_id?: string
  /** Default time, in microseconds since the Unix epoch, for events that carry none of their own. */
  timestamp_micros?: number
  /** User properties to set for this user. */
  user_properties?: Ga4UserProperties
  /** `ENFORCE_RECOMMENDATIONS` makes GA4 reject what `RELAXED` (the default) lets through. */
  validation_behavior?: 'RELAXED' | 'ENFORCE_RECOMMENDATIONS'
  /** The events (at most 25). A request may carry user properties and no events. */
  events?: Ga4Event[]
}

/** One finding from GA4's validation server. */
export interface Ga4ValidationMessage {
  /** The field the finding is about, e.g. `events` or `events.params`. */
  fieldPath?: string
  /** What is wrong, in Google's words. */
  description?: string
  /** Machine-readable class: `NAME_INVALID`, `NAME_RESERVED`, `VALUE_INVALID`, `VALUE_TOO_LONG`, `EXCEEDED_MAX_ENTITIES`, … */
  validationCode?: string
}

/** Google's JSON error envelope, with every field optional because the wire is not trusted. */
export interface Ga4ErrorBody {
  /** The error itself. */
  error?: {
    /** HTTP status repeated in the body. */
    code?: number
    /** Human-readable message. */
    message?: string
    /** Machine-readable status, e.g. `INVALID_ARGUMENT`. */
    status?: string
  }
}

/** What {@link Ga4Client.send} resolves with. */
export interface Ga4SendResponse {
  /** HTTP status of the accepted request (GA4 answers 204). */
  status: number
}

/**
 * Where and how requests are sent. Every field is optional and is read on
 * each request, so a value that reaches `process.env` after import still applies.
 */
export interface Ga4ConnectionOptions {
  /** The web stream's measurement ID (`G-XXXXXXXXXX`). Defaults to `$GA4_MEASUREMENT_ID`. */
  measurementId?: string
  /** The stream's Measurement Protocol API secret. Defaults to `$GA4_API_SECRET`. */
  apiSecret?: string
  /**
   * Origin requests go to. Defaults to `$GA4_BASE_URL`, then `https://www.google-analytics.com`.
   * Use `https://region1.google-analytics.com` to collect in the EU.
   */
  baseUrl?: string
  /** Per-request timeout in ms (default 10_000). */
  timeoutMs?: number
}

/** A connection with every value resolved, as {@link resolveGa4Connection} returns it. */
export interface Ga4Connection {
  /** The web stream's measurement ID. */
  measurementId: string
  /** The stream's Measurement Protocol API secret. Never log it. */
  apiSecret: string
  /** Origin requests go to, without a trailing slash or path. */
  baseUrl: string
  /** Per-request timeout in ms. */
  timeoutMs: number
}

/** The narrow HTTP client this bond uses to reach the Measurement Protocol. */
export interface Ga4Client {
  /**
   * Sends one request to `/mp/collect`. GA4 answers 204 whatever the payload
   * holds, so a resolved promise means "received", not "recorded".
   * @returns The HTTP status.
   */
  send(request: Ga4CollectRequest, options?: Ga4ConnectionOptions): Promise<Ga4SendResponse>
  /**
   * Sends one request to the validation server (`/debug/mp/collect`) with
   * strict validation. Nothing is recorded.
   * @returns Google's findings; an empty array when the request is valid.
   */
  validate(
    request: Ga4CollectRequest,
    options?: Ga4ConnectionOptions,
  ): Promise<Ga4ValidationMessage[]>
}

/** Options for {@link createProvider}. Every field is optional. */
export interface Ga4AnalyticsOptions extends Ga4ConnectionOptions {
  /**
   * Send every request to GA4's validation server instead of recording it, and
   * fail `flush()` with a {@link Ga4ValidationError} when Google reports a
   * problem. For development and tests only: **nothing is recorded while this is on.**
   */
  validate?: boolean
  /**
   * Identity for calls that carry neither `anonymousId` nor `userId` (default
   * `'anonymous'`). All such calls share one GA4 client.
   */
  defaultClientId?: string
  /** How long a queued event waits before it is sent, in ms (default 2000, at least 50). */
  flushIntervalMs?: number
  /** Most calls held in memory (default 10_000). Further calls are dropped and counted. */
  maxQueueEvents?: number
  /** Requests in flight at once during a flush (default 5). */
  concurrency?: number
  /** Longest event parameter value: 100 (default) for a standard property, 500 for Google Analytics 360. */
  maxParamValueLength?: number
  /** Where warnings go (default: the bonded logger, else the console). Each kind is reported at most once a minute. */
  warn?: (message: string, detail?: Record<string, unknown>) => void
}

/** Running counters, for health reporting and tests. Each `identify` / `track` / `page` / `group` call counts as one. */
export interface Ga4AnalyticsStats {
  /** Calls accepted into the queue. */
  queued: number
  /** Calls GA4 received (in validation mode: calls that passed validation). */
  sent: number
  /** Calls whose request failed (HTTP error, network error, or a validation finding). They are not retried. */
  failed: number
  /** Calls dropped before sending (queue full, or one event too large for a request). */
  dropped: number
  /** Calls waiting in memory right now. */
  pending: number
}

/** An analytics provider backed by Google Analytics 4, with its queue's lifecycle exposed. */
export interface Ga4AnalyticsProvider extends AnalyticsProvider {
  /** Records the group as a `join_group` event with `group_id` and the traits as parameters. */
  group(groupId: string, traits?: Record<string, unknown>): Promise<void>
  /** Resolves at once: a server-side provider holds no per-user state to reset. */
  reset(): Promise<void>
  /** Sends everything queued now. Rejects with the first error when a request fails; the other requests are still sent. */
  flush(): Promise<void>
  /** Sends what is left and stops the flush timer. Never rejects. Call before `process.exit()` or a serverless freeze. */
  shutdown(): Promise<void>
  /** Current counters. */
  stats(): Ga4AnalyticsStats
}
