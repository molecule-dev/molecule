/**
 * The Plausible analytics provider: each `track` / `page` call becomes one
 * event sent to Plausible's Events API. `identify`, `group` and `reset` send
 * nothing, because Plausible keeps no user profiles.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type { AnalyticsEvent, AnalyticsPageView, AnalyticsUserProps } from '@molecule/api-analytics'

import { sendPlausibleEvent } from './transport.js'
import type {
  PlausibleAnalyticsOptions,
  PlausibleAnalyticsProvider,
  PlausibleEvent,
  PlausibleRevenue,
  PlausibleSendResult,
  PlausibleStats,
} from './types.js'

/** The shortest time between two warnings of the same kind. */
const WARN_INTERVAL_MS = 60_000

/** A decimal amount written as text (`49`, `49.99`, `-5.00`). */
const DECIMAL = /^-?\d+(\.\d+)?$/

/** A three-letter currency code. */
const CURRENCY_CODE = /^[a-z]{3}$/i

/**
 * Whether a value is a plain object.
 * @param value - The value to test.
 * @returns `true` for a non-null, non-array object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reads a revenue amount.
 * @param value - A number or a decimal string.
 * @returns The amount, or `undefined` when the value is neither.
 */
const toAmount = (value: unknown): number | string | undefined => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return DECIMAL.test(text) ? text : undefined
}

/**
 * Reads an ISO 4217 currency code.
 * @param value - A three-letter code in any case.
 * @returns The code in upper case, or `undefined` when the value is not one.
 */
const toCurrency = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const code = value.trim()
  return CURRENCY_CODE.test(code) ? code.toUpperCase() : undefined
}

/**
 * Finds the revenue in an event's properties: either
 * `revenue: { amount, currency }`, or a `revenue` amount beside a `currency`
 * code.
 * @param properties - The event's properties.
 * @returns The revenue and the property names it was read from, or `undefined` when there is none.
 */
const readRevenue = (
  properties: Record<string, unknown>,
): { revenue: PlausibleRevenue; names: string[] } | undefined => {
  const raw = properties.revenue
  const nested = isRecord(raw) ? raw : null
  const amount = toAmount(nested ? nested.amount : raw)
  const currency = toCurrency(nested ? nested.currency : properties.currency)
  if (amount === undefined || currency === undefined) return undefined
  return { revenue: { currency, amount }, names: nested ? ['revenue'] : ['revenue', 'currency'] }
}

/**
 * Creates a Plausible analytics provider.
 *
 * Nothing is read up front: the domain and base URL are resolved on every
 * call, so an option left unset follows `PLAUSIBLE_DOMAIN` /
 * `PLAUSIBLE_BASE_URL` even when they are set after the provider is created.
 * `track()` and `page()` resolve once Plausible has answered, and reject when
 * the domain is not configured, on an HTTP error and on a network failure.
 *
 * @param options - Site and endpoint settings; unset fields fall back to `PLAUSIBLE_*` env vars.
 * @returns The provider.
 */
export function createProvider(
  options: PlausibleAnalyticsOptions = {},
): PlausibleAnalyticsProvider {
  const counters: PlausibleStats = { sent: 0, dropped: 0, failed: 0 }
  const inFlight = new Set<Promise<void>>()
  const lastWarnAt = new Map<string, number>()

  const warn = (kind: string, message: string, detail: Record<string, unknown>): void => {
    const at = Date.now()
    const last = lastWarnAt.get(kind)
    if (last !== undefined && at - last < WARN_INTERVAL_MS) return
    lastWarnAt.set(kind, at)
    try {
      if (options.warn) options.warn(`Plausible analytics: ${message}`, detail)
      else console.warn(`Plausible analytics: ${message}`, detail)
    } catch (_error) {
      // Intentional: a throwing warn sink must not fail the event it reports on.
    }
  }

  const deliver = async (event: PlausibleEvent): Promise<void> => {
    let result: PlausibleSendResult
    try {
      result = await sendPlausibleEvent(event, {
        domain: options.domain,
        baseUrl: options.baseUrl,
        siteUrl: options.siteUrl,
        timeoutMs: options.timeoutMs,
      })
    } catch (error) {
      counters.failed++
      throw error
    }
    if (result.dropped === 0) {
      counters.sent++
      return
    }
    // Plausible answers 202 for an event it then discards, so the response
    // header is the only sign that nothing was recorded.
    counters.dropped++
    if (!result.visitorIp) {
      warn(
        'dropped-without-visitor',
        "Plausible discarded an event that was sent without a visitor's IP address (it filters out data-center traffic). " +
          "Wrap request handling in runWithPlausibleVisitor({ userAgent, ip }, handler) so events carry the visitor's own User-Agent and IP address.",
        { event: event.name, domain: result.domain },
      )
    } else if (counters.sent === 0) {
      warn(
        'dropped-all',
        `Plausible has discarded all ${counters.dropped} event(s) sent so far. ` +
          "Check that PLAUSIBLE_DOMAIN is exactly the site's domain in Plausible, and that the IP address given to runWithPlausibleVisitor is the visitor's, not a proxy's.",
        { event: event.name, domain: result.domain, dropped: counters.dropped },
      )
    }
  }

  const send = (event: PlausibleEvent): Promise<void> => {
    const pending = deliver(event)
    inFlight.add(pending)
    const settle = (): void => {
      inFlight.delete(pending)
    }
    // The caller owns the rejection; this branch only clears the bookkeeping.
    pending.then(settle, (_error: unknown) => settle())
    return pending
  }

  return {
    async identify(_user: AnalyticsUserProps): Promise<void> {
      // Plausible keeps no user profiles and accepts no user id: nothing is sent.
    },
    async track(event: AnalyticsEvent): Promise<void> {
      const properties = event.properties ?? {}
      const found = readRevenue(properties)
      const props = found
        ? Object.fromEntries(
            Object.entries(properties).filter(([name]) => !found.names.includes(name)),
          )
        : properties
      // `userId`, `anonymousId` and `timestamp` have no place in Plausible's
      // API: it identifies no one and stamps each event on arrival.
      return send({ name: event.name, props, revenue: found?.revenue })
    },
    async page(pageView: AnalyticsPageView): Promise<void> {
      return send({
        name: 'pageview',
        url: pageView.url || pageView.path,
        referrer: pageView.referrer,
        props: {
          page_name: pageView.name,
          page_category: pageView.category,
          ...pageView.properties,
        },
      })
    },
    async group(_groupId: string, _traits?: Record<string, unknown>): Promise<void> {
      // Plausible has no groups: nothing is sent.
    },
    async reset(): Promise<void> {
      // Plausible keeps no identity on the server or the visitor: nothing to reset.
    },
    async flush(): Promise<void> {
      await Promise.allSettled([...inFlight])
    },
    stats(): PlausibleStats {
      return { ...counters }
    },
  }
}

/**
 * The default provider, configured from `PLAUSIBLE_DOMAIN` and
 * `PLAUSIBLE_BASE_URL`. Both are read on every call, so env loaded after
 * import still applies.
 */
export const provider: PlausibleAnalyticsProvider = createProvider()
