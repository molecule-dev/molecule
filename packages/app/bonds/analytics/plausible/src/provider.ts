/**
 * Plausible Analytics provider for molecule.dev frontend.
 *
 * Sends each event straight to Plausible's Events API with the browser's own `fetch` (or
 * `navigator.sendBeacon`); no Plausible script is loaded and nothing is stored in the browser.
 *
 * @module
 */

import type {
  AnalyticsEvent,
  AnalyticsPageView,
  AnalyticsProvider,
  AnalyticsUserProps,
} from '@molecule/app-analytics'

import {
  buildEventPayload,
  normalizeDomain,
  PLAUSIBLE_PAGEVIEW_EVENT,
  toRevenue,
} from './payload.js'
import { getIgnoreReason } from './privacy.js'
import { resolveEventEndpoint, sendEvent } from './transport.js'
import type {
  PlausibleEventInput,
  PlausibleEventPayload,
  PlausibleOptions,
  PlausibleRevenue,
} from './types.js'

/** The parts of an event the provider reads from the call and the page. */
type EventParts = Omit<PlausibleEventInput, 'domain' | 'hashMode'>

/**
 * Takes revenue out of a custom event's properties. Two shapes are read: `revenue` as an object
 * `{ currency, amount }`, or `revenue` as a number or decimal string beside a `currency` code.
 * Valid revenue is removed from the properties and sent as Plausible revenue; anything else stays
 * an ordinary property.
 *
 * @param properties - The event's properties.
 * @returns The properties without valid revenue, and the revenue itself.
 */
const splitRevenue = (
  properties: Record<string, unknown> | undefined,
): { properties?: Record<string, unknown>; revenue?: PlausibleRevenue } => {
  if (!properties || !Object.hasOwn(properties, 'revenue')) return { properties }
  const raw = properties.revenue
  const revenue = toRevenue(
    raw !== null && typeof raw === 'object' ? raw : { amount: raw, currency: properties.currency },
  )
  if (!revenue) return { properties }
  const rest: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(properties)) {
    if (name !== 'revenue') rest[name] = value
  }
  return { properties: rest, revenue }
}

/**
 * The address of the current page, for events that do not name one.
 * @returns `location.href`, or an empty string outside a browser page.
 */
const currentUrl = (): string => (typeof location === 'undefined' ? '' : location.href)

/**
 * The page the visitor came from, as the browser reports it.
 * @returns `document.referrer`, or an empty string outside a browser page.
 */
const currentReferrer = (): string => (typeof document === 'undefined' ? '' : document.referrer)

/**
 * Makes a page address absolute. Core auto-tracking passes a path with its query and fragment
 * (`/settings?tab=2`), and Plausible reads the hostname from the URL it is sent.
 *
 * @param pageView - The page view, with an optional `url` or `path`.
 * @returns The absolute address of the page.
 */
const resolvePageUrl = (pageView: AnalyticsPageView): string => {
  const target = pageView.url || pageView.path
  const base = currentUrl()
  if (!target) return base
  try {
    return new URL(target, base || undefined).href
  } catch (_error) {
    // Intentional: an address that cannot be resolved is sent as written; the payload scrub
    // works on any text and Plausible reports a value it cannot use.
    return target
  }
}

/** Methods for a provider that sends nothing. */
const noopProvider = (): AnalyticsProvider => {
  const noop = async (): Promise<void> => {}
  return { identify: noop, track: noop, page: noop, group: noop, reset: noop, flush: noop }
}

/**
 * Creates a Plausible analytics provider. Each `track` and `page` call sends one event to
 * `<apiHost>/api/event`, the request Plausible's own script makes, after the scrub described on
 * `buildEventPayload` (credential-named properties and URL parameters become `[REDACTED]`, URL
 * userinfo is removed, the URL fragment is removed unless `hashMode` is set).
 *
 * No event is sent outside a browser page, from localhost, `file://` or an automated browser
 * (unless `trackLocalhost` is set; the first such skip logs one console warning), for a visitor
 * with Do-Not-Track turned on (unless `respectDoNotTrack` is `false`), or when `optOut` returns
 * `true` or throws.
 *
 * Delivery never rejects: a refused or failed request goes to `onError`, or the first one is
 * logged with `console.warn`. `flush()` resolves once every event already started has settled.
 *
 * Plausible counts visitors without cookies or identifiers, and its data policy forbids sending
 * personal data, so `identify`, `group` and `reset` send nothing and properties named `userId`,
 * `anonymousId` or `email` are left out. `AnalyticsEvent.timestamp`, `userId` and `anonymousId`
 * are not honored: Plausible stamps the time it receives an event.
 *
 * Revenue for a revenue goal is read from a custom event's properties: `revenue` as
 * `{ currency, amount }`, or a numeric `revenue` beside a `currency` code. Invalid revenue stays an
 * ordinary property.
 *
 * Without a `domain` this logs one actionable warning naming `VITE_PLAUSIBLE_DOMAIN` and returns
 * a provider that sends nothing.
 *
 * @param options - Plausible configuration: `domain` (required to send), `apiHost`, `hashMode`,
 * `trackLocalhost`, `respectDoNotTrack`, `optOut`, `transport` and `onError`.
 * @returns An `AnalyticsProvider` that sends events to Plausible.
 */
export const createProvider = (options: PlausibleOptions = {}): AnalyticsProvider => {
  const domain = normalizeDomain(options.domain ?? '')
  if (!domain) {
    console.warn(
      '[analytics] Plausible domain not configured — analytics events will NOT be delivered. ' +
        'Pass createProvider({ domain }) with the site domain as added in Plausible ' +
        '(canonical source: import.meta.env.VITE_PLAUSIBLE_DOMAIN) or skip bonding the provider.',
    )
    return noopProvider()
  }

  const endpoint = resolveEventEndpoint(options.apiHost)
  const transport = options.transport ?? 'fetch'
  const hashMode = options.hashMode === true
  const pending = new Set<Promise<void>>()
  let warnedFailure = false
  let warnedIgnore = false

  /**
   * Hands a delivery failure to `onError`, or logs the first one.
   * @param error - What went wrong.
   * @param payload - The scrubbed body, when the event was built.
   */
  const report = (error: unknown, payload: PlausibleEventPayload | undefined): void => {
    if (options.onError) {
      try {
        options.onError(error, payload)
      } catch (_error) {
        // Intentional: analytics must never break the caller, including through its own
        // error handler.
      }
      return
    }
    if (warnedFailure) return
    warnedFailure = true
    console.warn(
      '[analytics] A Plausible event was not delivered (later failures are not logged; pass ' +
        'createProvider({ onError }) to see each one). An ad blocker or a wrong apiHost is the ' +
        'usual cause.',
      error,
    )
  }

  /**
   * Whether this event must not be sent, by the page checks and then `optOut`.
   * @returns `true` to send nothing.
   */
  const isSkipped = async (): Promise<boolean> => {
    const reason = getIgnoreReason(options)
    if (reason === 'localhost' || reason === 'automation') {
      if (!warnedIgnore) {
        warnedIgnore = true
        console.warn(
          `[analytics] Plausible events are not sent from this page (${reason}). Pass ` +
            'createProvider({ trackLocalhost: true }) to send them from development and test runs.',
        )
      }
      return true
    }
    if (reason !== undefined) return true
    if (!options.optOut) return false
    try {
      return (await options.optOut()) === true
    } catch (error) {
      report(error, undefined)
      return true
    }
  }

  /**
   * Checks, builds and sends one event. Never rejects.
   * @param parts - Reads the event's name, URL, referrer, properties and revenue, once the
   * checks have passed.
   */
  const deliver = async (parts: () => EventParts): Promise<void> => {
    let payload: PlausibleEventPayload | undefined
    try {
      if (await isSkipped()) return
      payload = buildEventPayload({ ...parts(), domain, hashMode })
      await sendEvent(endpoint, payload, transport)
    } catch (error) {
      report(error, payload)
    }
  }

  /**
   * Starts a delivery and keeps it until it settles, for `flush`.
   * @param parts - Reads the event, once the checks have passed.
   * @returns A promise that settles with the delivery.
   */
  const enqueue = (parts: () => EventParts): Promise<void> => {
    const delivery = deliver(parts)
    pending.add(delivery)
    void delivery.then(() => pending.delete(delivery))
    return delivery
  }

  return {
    async identify(_user: AnalyticsUserProps): Promise<void> {
      // Plausible has no user identity, and its data policy forbids personal data.
    },

    track(event: AnalyticsEvent): Promise<void> {
      return enqueue(() => {
        const { properties, revenue } = splitRevenue(event.properties)
        return {
          name: event.name,
          url: currentUrl(),
          referrer: currentReferrer(),
          properties,
          revenue,
        }
      })
    },

    page(pageView: AnalyticsPageView): Promise<void> {
      return enqueue(() => ({
        name: PLAUSIBLE_PAGEVIEW_EVENT,
        url: resolvePageUrl(pageView),
        referrer: pageView.referrer ?? currentReferrer(),
        properties: {
          page_name: pageView.name,
          page_category: pageView.category,
          ...pageView.properties,
        },
      }))
    },

    async group(_groupId: string, _traits?: Record<string, unknown>): Promise<void> {
      // Plausible has no groups; nothing is sent.
    },

    async reset(): Promise<void> {
      // Plausible stores no identity in the browser, so there is nothing to clear.
    },

    async flush(): Promise<void> {
      await Promise.all(pending)
    },
  }
}

/** Default Plausible provider instance (lazy-initialized via Proxy on first method call). */
let _provider: AnalyticsProvider | null = null
/**
 * Lazy-initialized Plausible analytics provider singleton. It cannot receive options, so it has no
 * domain and sends nothing (logging one warning); bond `createProvider({ domain })` instead.
 */
export const provider: AnalyticsProvider = new Proxy({} as AnalyticsProvider, {
  get(_, prop, receiver) {
    if (!_provider) _provider = createProvider()
    return Reflect.get(_provider, prop, receiver)
  },
  // set trap: methods run with `this` bound to the proxy — without it, instance-state writes land on the dummy target and are lost (see api-push-notifications-web-push)
  set(_, prop, value) {
    if (!_provider) _provider = createProvider()
    return Reflect.set(_provider, prop, value)
  },
})
