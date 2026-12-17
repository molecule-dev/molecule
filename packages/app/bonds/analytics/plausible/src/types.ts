/**
 * Plausible app analytics types for molecule.dev.
 *
 * @module
 */

export type {
  AnalyticsEvent,
  AnalyticsPageView,
  AnalyticsProvider,
  AnalyticsUserProps,
} from '@molecule/app-analytics'

/**
 * How an event request leaves the browser. `fetch` (the default) sends no cookies and no
 * `Referer` header, and reports a failed delivery. `beacon` queues the request with
 * `navigator.sendBeacon`, which can do neither, and falls back to `fetch` when the browser has
 * no `sendBeacon` or refuses to queue the request.
 */
export type PlausibleTransport = 'fetch' | 'beacon'

/** A custom property value as Plausible stores it: a scalar, never an object or an array. */
export type PlausiblePropValue = string | number | boolean

/**
 * Revenue attached to a custom event, as Plausible's revenue goals read it. `currency` is an
 * ISO 4217 code (`USD`, `EUR`) and must match the currency set on the revenue goal; `amount` is a
 * number or a decimal string (`49.99` or `'49.99'`).
 */
export interface PlausibleRevenue {
  /** ISO 4217 currency code, three letters. */
  currency: string
  /** The amount, as a finite number or a decimal string. */
  amount: number | string
}

/**
 * Why an event was not sent: there is no browser page (`no-browser`), the page is on localhost or
 * `file://` (`localhost`), the browser is automated (`automation`), the visitor has Do-Not-Track
 * turned on (`do-not-track`), or the `optOut` option returned `true` (`opt-out`).
 */
export type PlausibleIgnoreReason =
  'no-browser' | 'localhost' | 'automation' | 'do-not-track' | 'opt-out'

/**
 * The JSON body sent to Plausible's `POST /api/event`, with the short keys Plausible's own
 * browser script uses.
 */
export interface PlausibleEventPayload {
  /** Event name. `pageview` records a page view; any other name is a custom event. */
  n: string
  /** URL of the page the event happened on, already scrubbed. */
  u: string
  /** The site's domain as added in Plausible. */
  d: string
  /** Referrer URL, already scrubbed, or `null` when there is none. */
  r: string | null
  /** Custom properties: at most 30 scalar values. */
  p?: Record<string, PlausiblePropValue>
  /** `1` for a site with hash-based routing, so Plausible keeps the URL fragment as the page. */
  h?: 1
  /** Revenue of a custom event, for a revenue goal. */
  $?: PlausibleRevenue
}

/**
 * The raw values `buildEventPayload` scrubs and fits into a {@link PlausibleEventPayload}.
 */
export interface PlausibleEventInput {
  /** Event name. `pageview` records a page view; any other name is a custom event. */
  name: string
  /** URL of the page the event happened on. */
  url: string
  /** The site's domain as added in Plausible. */
  domain: string
  /** Referrer URL, if there is one. */
  referrer?: string | null
  /** Custom properties; nested values are sent as JSON text. */
  properties?: Record<string, unknown>
  /** Keep the URL fragment and mark the event for hash-based routing. */
  hashMode?: boolean
  /** Revenue of a custom event. Left out when the currency or the amount is not valid. */
  revenue?: PlausibleRevenue
}

/**
 * Options for creating a Plausible provider.
 */
export interface PlausibleOptions {
  /**
   * The site's domain as added in Plausible (`example.com`). It is cleaned the way Plausible
   * cleans a new site's domain (`https://Example.com/` sends `example.com`), because Plausible
   * accepts an event for an unknown domain and then drops it. A comma-separated list sends each
   * event to several sites. Without it the provider sends nothing.
   */
  domain?: string
  /**
   * Origin of the Plausible instance events are sent to, for a self-hosted instance or a proxy.
   * The request goes to `<apiHost>/api/event`. Defaults to `PLAUSIBLE_DEFAULT_API_HOST`. A host
   * without a scheme gets `https://`, and a value that already ends in `/api/event` is used as it
   * is. A path on the app's own origin works too (`/stats` sends to `/stats/api/event`).
   */
  apiHost?: string
  /**
   * Set for an app with hash-based routing (`/#/settings`): the URL fragment is kept and Plausible
   * reports it as part of the page. Otherwise the fragment is removed before sending.
   */
  hashMode?: boolean
  /**
   * Send events from localhost, `file://` pages and automated browsers too. By default these are
   * skipped, as Plausible's own script does, so development and test runs stay out of the stats.
   */
  trackLocalhost?: boolean
  /**
   * Send nothing for a visitor whose browser has Do-Not-Track turned on. Defaults to `true`; pass
   * `false` to count those visitors as well.
   */
  respectDoNotTrack?: boolean
  /**
   * Checked before every event: return `true` to send nothing (a consent manager's answer, or
   * Plausible's own self-exclusion flag: `() => storage.getItem(PLAUSIBLE_OPT_OUT_KEY) === 'true'`
   * with the storage your app uses). May be async. If it throws, the event is not sent.
   */
  optOut?: () => boolean | Promise<boolean>
  /** How the request is sent. Defaults to `'fetch'`. */
  transport?: PlausibleTransport
  /**
   * Called when an event could not be delivered: Plausible refused it (`PlausibleApiError`), the
   * request failed (offline, or blocked by an ad blocker), or `optOut` threw. Delivery failures
   * never reject `track` or `page`; without this option the first one is logged with
   * `console.warn` and later ones are not. The payload is the scrubbed body that was sent, or
   * `undefined` when the event was never built. An error thrown here is ignored.
   */
  onError?: (error: unknown, payload: PlausibleEventPayload | undefined) => void
}
