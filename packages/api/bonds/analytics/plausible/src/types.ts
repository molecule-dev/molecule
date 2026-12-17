/**
 * Types for the Plausible analytics provider and its Events API client.
 *
 * @module
 */

import type { AnalyticsProvider } from '@molecule/api-analytics'

/**
 * The visitor an event belongs to. Plausible has no cookies and no user ids:
 * it recognises a visitor by the `User-Agent` and IP address of the request
 * that carries the event, so a server must pass on the visitor's own.
 */
export interface PlausibleVisitor {
  /** The visitor's own `User-Agent` request header. Sent to Plausible as `User-Agent`. */
  userAgent?: string
  /**
   * The visitor's IP address (IPv4 or IPv6), or the comma-separated list from an incoming
   * `X-Forwarded-For` header with the visitor's address first. Sent to Plausible as
   * `X-Forwarded-For`; entries that are not IP addresses are left out.
   */
  ip?: string
  /**
   * The page the visitor is on (for an API request, usually its `Referer` header). Used as the
   * event's `url` when the event names no page, and as the base for a relative one.
   */
  url?: string
}

/** Revenue attached to an event. Plausible records it only for a goal set up as a revenue goal. */
export interface PlausibleRevenue {
  /** ISO 4217 currency code, e.g. `USD`. */
  currency: string
  /** The amount, as a number or a decimal string (`49.99` or `'49.99'`). */
  amount: number | string
}

/** A custom property value Plausible accepts: scalars only. */
export type PlausiblePropValue = string | number | boolean

/** One event for {@link sendPlausibleEvent}, before the site's defaults are filled in. */
export interface PlausibleEvent {
  /** The event name. `pageview` records a page view; any other name is a custom event (a goal). */
  name: string
  /**
   * The page the event happened on: an absolute URL, or a path resolved against the visitor's
   * page or the site. Defaults to the visitor's page, then to the site's root.
   */
  url?: string
  /** The referrer of the visit. */
  referrer?: string
  /**
   * Custom properties. Values are made to fit Plausible's limits: scalars are kept, a `Date`
   * becomes an ISO string, a `bigint` a string, an object or array its JSON text; `null`,
   * `undefined`, empty strings and non-finite numbers are left out; a value is cut at 2000
   * characters, a name longer than 300 characters is left out, and only the first 30 are sent.
   */
  props?: Record<string, unknown>
  /** Revenue for this event. */
  revenue?: PlausibleRevenue
  /** `false` keeps the event out of bounce-rate calculations. Plausible's default is `true`. */
  interactive?: boolean
}

/** The JSON body of `POST /api/event`, exactly as it is sent. */
export interface PlausibleEventPayload {
  /** The event name. */
  name: string
  /** The absolute URL of the page the event happened on. */
  url: string
  /** The site's domain in Plausible. */
  domain: string
  /** The referrer of the visit. */
  referrer?: string
  /** Custom properties, already within Plausible's limits. */
  props?: Record<string, PlausiblePropValue>
  /** Revenue for this event. */
  revenue?: PlausibleRevenue
  /** Whether the event counts for bounce-rate calculations. */
  interactive?: boolean
}

/** Where and how events are sent. Every field is optional. */
export interface PlausibleConfig {
  /**
   * The site's domain in Plausible. Defaults to `$PLAUSIBLE_DOMAIN`. A leading `https://` and a
   * trailing slash are ignored. Comma-separate several domains to send each event to every one.
   */
  domain?: string
  /** Plausible's origin. Defaults to `$PLAUSIBLE_BASE_URL`, then `https://plausible.io`. */
  baseUrl?: string
  /**
   * The origin visitors browse the site on, used for an event that names no page and as the base
   * for a relative path. Defaults to `https://<domain>`. Set it when the site is served from
   * another host than its Plausible domain (`https://app.example.com`).
   */
  siteUrl?: string
  /** Per-request timeout in ms (default 10 000, never less than 100). */
  timeoutMs?: number
}

/** Options for {@link sendPlausibleEvent}. */
export interface PlausibleSendOptions extends PlausibleConfig {
  /**
   * The visitor this event belongs to. Defaults to the visitor of the surrounding
   * `runWithPlausibleVisitor()` call.
   */
  visitor?: PlausibleVisitor
}

/** What Plausible answered for one event. */
export interface PlausibleSendResult {
  /** The HTTP status (202 for an accepted event). */
  status: number
  /**
   * How many events Plausible accepted but discarded, from its `x-plausible-dropped` response
   * header. `0` means the event was recorded.
   */
  dropped: number
  /** The domain the event was sent for. */
  domain: string
  /** Whether the request carried a visitor's IP address (`X-Forwarded-For`). */
  visitorIp: boolean
}

/** The JSON body of a non-2xx Plausible response. */
export interface PlausibleErrorBody {
  /** Validation messages by request field, e.g. `{ domain: ["can't be blank"] }`. */
  errors: Record<string, string[]>
  /** A single error message, when the body carried one instead of per-field messages. */
  error: string | undefined
}

/** Options for {@link createProvider}. Every field is optional. */
export interface PlausibleAnalyticsOptions extends PlausibleConfig {
  /**
   * Where warnings about discarded events go (default `console.warn`), at most one a minute for
   * each kind. Never routed through a logger bond.
   */
  warn?: (message: string, detail?: Record<string, unknown>) => void
}

/** Running counters, for health reporting and tests. */
export interface PlausibleStats {
  /** Events Plausible accepted and recorded. */
  sent: number
  /** Events Plausible accepted but discarded (its `x-plausible-dropped` response header). */
  dropped: number
  /** Events that were not accepted: missing configuration, an HTTP error or a network failure. */
  failed: number
}

/** An analytics provider backed by Plausible. */
export interface PlausibleAnalyticsProvider extends AnalyticsProvider {
  /** Sends nothing: Plausible has no groups. Present so `group()` call sites keep working. */
  group(groupId: string, traits?: Record<string, unknown>): Promise<void>
  /** Sends nothing: Plausible keeps no identity to reset. */
  reset(): Promise<void>
  /** Waits for every event still being sent. Never rejects. */
  flush(): Promise<void>
  /** Sent / dropped / failed counters. */
  stats(): PlausibleStats
}
