/**
 * Google Analytics 4 analytics provider for molecule.dev frontend.
 *
 * Uses Google's gtag.js, loaded from a script tag on first use (no npm dependency).
 *
 * @module
 */

import type {
  AnalyticsEvent,
  AnalyticsPageView,
  AnalyticsProvider,
  AnalyticsUserProps,
} from '@molecule/app-analytics'

import { GA4_DEFAULT_SCRIPT_URL, GA4_MEASUREMENT_ID_PATTERN } from './constants.js'
import { getBrowserPage, installGtag } from './gtag.js'
import {
  containsEmail,
  scrubText,
  toAbsoluteUrl,
  toEventName,
  toEventParams,
  toUserProperties,
} from './privacy.js'
import type { Ga4ConsentSettings, Ga4Options, Ga4Provider, GtagFunction } from './types.js'

/** The page fields gtag.js would otherwise read raw from `location` and `document`. */
interface PageContext {
  page_location?: string
  page_referrer?: string
  page_title?: string
}

/** Warnings already shown on this page: each is actionable once, not on every event. */
const shownWarnings = new Set<string>()

/** User properties set on this page; gtag.js keeps them until the page unloads. */
const userPropertyNames = new Set<string>()

const warnOnce = (key: string, message: string): void => {
  if (shownWarnings.has(key)) return
  shownWarnings.add(key)
  console.warn(message)
}

const warnPii = (field: string): void =>
  warnOnce(
    `pii:${field}`,
    `[analytics] GA4: dropped the field "${field}" — Google Analytics forbids personally ` +
      'identifiable information (email addresses, phone numbers, names, postal addresses). ' +
      'Send an internal ID or a non-identifying attribute instead.',
  )

const warnScriptError = (src: string): void =>
  warnOnce(
    `script:${src}`,
    `[analytics] GA4: gtag.js failed to load from ${src} — events stay queued in ` +
      'window.dataLayer and are NOT delivered. Usual causes: an ad or tracking blocker, a ' +
      'Content Security Policy that does not allow www.googletagmanager.com (pass ' +
      "createProvider({ nonce }) for the script) or an unreachable 'scriptUrl'.",
  )

/** A GA4 client ID in gtag.js's own format: a random number, a dot, a Unix time in seconds. */
const newClientId = (): string => {
  const random = globalThis.crypto?.getRandomValues
    ? globalThis.crypto.getRandomValues(new Uint32Array(1))[0]
    : Math.floor(Math.random() * 0xffffffff)
  return `${random}.${Math.floor(Date.now() / 1000)}`
}

const noopProvider = (): Ga4Provider => {
  const noop = async (): Promise<void> => {}
  return {
    identify: noop,
    track: noop,
    page: noop,
    group: noop,
    reset: noop,
    flush: noop,
    updateConsent: noop,
  }
}

/** The document's referrer, scrubbed; `undefined` outside a browser. */
const documentReferrer = (): string | undefined => {
  const page = getBrowserPage()
  return page ? scrubText(page.document.referrer) : undefined
}

const sameContext = (a: PageContext | undefined, b: PageContext): boolean =>
  a !== undefined &&
  a.page_location === b.page_location &&
  a.page_referrer === b.page_referrer &&
  a.page_title === b.page_title

/**
 * Creates a Google Analytics 4 provider backed by gtag.js. Nothing touches the page until the
 * first call: that call creates `window.dataLayer` and `window.gtag` (or reuses the page's own),
 * adds the gtag.js script once, sends consent defaults, and configures the measurement ID with
 * automatic page views off (`page()` sends them) and Google signals and ad personalization off
 * unless enabled.
 *
 * gtag.js reads the page URL, referrer and title itself and would send credentials in them
 * (`?token=…`, `#access_token=…`). The provider therefore sets scrubbed `page_location`,
 * `page_referrer` and `page_title` at gtag's global scope before configuring and again whenever
 * the URL changes, so automatic events (`user_engagement`, `session_start`) carry the scrubbed
 * values too.
 *
 * Every parameter and user property is credential-redacted, stripped of personal data (Google
 * forbids it; each dropped field logs one warning) and given a GA4-valid name: `auth.login` is
 * sent as `auth_login`, a reserved name such as `error` as `custom_error`. `identify()` never
 * sends `email` or `name`, and skips a `userId` that is an email address (with a warning).
 *
 * Without a measurement ID, or with one that is not a GA4 `G-…` ID, nothing is loaded: the
 * provider logs one warning naming VITE_GA4_MEASUREMENT_ID and every method resolves without
 * doing anything. Outside a browser, without a `gtag` option, every method also does nothing.
 *
 * @param options - The measurement ID plus optional loader URL, server container, custom gtag,
 * consent defaults, Google signals, debug mode and CSP nonce.
 * @returns A {@link Ga4Provider} backed by gtag.js.
 */
export const createProvider = (options?: Ga4Options): Ga4Provider => {
  const measurementId = options?.measurementId?.trim() ?? ''
  if (!measurementId) {
    console.warn(
      '[analytics] GA4 measurement ID not configured — analytics events will NOT be delivered. ' +
        'Pass createProvider({ measurementId }) (canonical source: ' +
        'import.meta.env.VITE_GA4_MEASUREMENT_ID, the "G-…" ID of your GA4 web data stream) ' +
        'or skip bonding the provider entirely.',
    )
    return noopProvider()
  }
  if (!GA4_MEASUREMENT_ID_PATTERN.test(measurementId)) {
    console.warn(
      '[analytics] GA4 measurement ID is not a Google Analytics 4 ID — analytics events will NOT ' +
        'be delivered. Expected "G-" followed by capital letters and digits (Admin → Data ' +
        'streams → your web stream). Universal Analytics "UA-" IDs no longer collect data, ' +
        '"GTM-" IDs are Tag Manager containers, and the Measurement Protocol API secret never ' +
        'belongs in browser code. Set VITE_GA4_MEASUREMENT_ID to the "G-…" ID.',
    )
    return noopProvider()
  }

  const config: Record<string, unknown> = {
    send_page_view: false, // page() sends page views, from auto-tracking or the app
    allow_google_signals: options?.allowGoogleSignals ?? false,
    allow_ad_personalization_signals: options?.allowAdPersonalizationSignals ?? false,
    ...(options?.serverContainerUrl ? { server_container_url: options.serverContainerUrl } : {}),
    // GA4 treats a debug_mode field of any value, false included, as debug traffic.
    ...(options?.debug === true ? { debug_mode: true } : {}),
  }

  let gtag: GtagFunction | undefined
  let context: PageContext | undefined

  /**
   * The scrubbed context for a page. Without an explicit referrer, a new URL's referrer is the
   * previous page (Google's single-page app guidance), while the same URL keeps its referrer, so
   * the first page view still carries the external referrer that attributes the session.
   */
  const contextFor = (
    location: string | undefined,
    title: string | undefined,
    referrer: string | undefined,
  ): PageContext => {
    const next: PageContext = {}
    if (location !== undefined) next.page_location = location
    const previous = context
    const pageReferrer =
      referrer ??
      (previous?.page_location !== undefined && previous.page_location !== location
        ? previous.page_location
        : (previous?.page_referrer ?? documentReferrer()))
    if (pageReferrer !== undefined) next.page_referrer = pageReferrer
    if (title !== undefined) next.page_title = title
    return next
  }

  const setContext = (send: GtagFunction, next: PageContext): void => {
    if (Object.keys(next).length === 0 || sameContext(context, next)) return
    send('set', { ...next })
    context = next
  }

  /** Sets the context from the document when the URL changed since it was last set. */
  const followPage = (send: GtagFunction): void => {
    const page = getBrowserPage()
    if (!page) return
    const location = scrubText(page.window.location.href)
    if (location === context?.page_location) return
    setContext(send, contextFor(location, scrubText(page.document.title), undefined))
  }

  const start = (): GtagFunction | undefined => {
    if (gtag) return gtag
    let send: GtagFunction
    let sendJs = false
    if (options?.gtag) {
      send = options.gtag
    } else {
      const installed = installGtag({
        measurementId,
        scriptUrl: options?.scriptUrl ?? GA4_DEFAULT_SCRIPT_URL,
        nonce: options?.nonce,
        onScriptError: warnScriptError,
      })
      if (!installed) return undefined
      send = installed.gtag
      sendJs = installed.defined
    }
    // Google's order: consent defaults, then `js`, then config. The scrubbed page context is
    // set before config so the very first hit already carries it.
    if (options?.consent) send('consent', 'default', { ...options.consent })
    if (sendJs) send('js', new Date())
    followPage(send)
    send('config', measurementId, { ...config })
    gtag = send
    return send
  }

  return {
    async identify(user: AnalyticsUserProps): Promise<void> {
      const send = start()
      if (!send) return
      const userId = typeof user.userId === 'string' ? user.userId.trim() : ''
      if (userId && containsEmail(userId)) {
        warnOnce(
          'user_id:email',
          '[analytics] GA4: identify() was given an email address as userId — Google Analytics ' +
            'forbids personally identifiable information, so user_id was NOT set. Pass your ' +
            'internal user ID instead.',
        )
      } else if (userId) {
        send('set', { user_id: scrubText(userId) })
      }
      // `email` and `name` are personal data GA4 must not receive: deliberately never sent.
      const properties = toUserProperties(user.traits, warnPii)
      const names = Object.keys(properties)
      if (names.length === 0) return
      send('set', 'user_properties', properties)
      for (const name of names) userPropertyNames.add(name)
    },

    async track(event: AnalyticsEvent): Promise<void> {
      const send = start()
      if (!send) return
      followPage(send)
      // gtag.js stamps events itself: a client-set `timestamp` cannot be honored in the browser.
      send('event', toEventName(event.name), {
        ...toEventParams(event.properties, warnPii),
        send_to: measurementId,
      })
    },

    async page(pageView: AnalyticsPageView): Promise<void> {
      const send = start()
      if (!send) return
      const browser = getBrowserPage()
      const here = browser?.window.location.href
      const rawUrl = pageView.url ?? pageView.path ?? here
      const title = pageView.name ?? browser?.document.title
      const next = contextFor(
        rawUrl !== undefined ? scrubText(toAbsoluteUrl(rawUrl, here)) : undefined,
        title !== undefined ? scrubText(title) : undefined,
        pageView.referrer !== undefined ? scrubText(pageView.referrer) : undefined,
      )
      setContext(send, next)
      send('event', 'page_view', {
        ...toEventParams(pageView.properties, warnPii),
        ...(pageView.category !== undefined ? { page_category: scrubText(pageView.category) } : {}),
        ...next,
        send_to: measurementId,
      })
    },

    async group(groupId: string, traits?: Record<string, unknown>): Promise<void> {
      const send = start()
      if (!send) return
      const company = scrubText(String(groupId))
      send('set', 'user_properties', { company })
      userPropertyNames.add('company')
      followPage(send)
      send('event', 'join_group', {
        ...toEventParams(traits, warnPii),
        group_id: company,
        send_to: measurementId,
      })
    },

    async reset(): Promise<void> {
      const send = start()
      if (!send) return
      send('set', { user_id: null, client_id: newClientId() })
      if (userPropertyNames.size === 0) return
      send(
        'set',
        'user_properties',
        Object.fromEntries([...userPropertyNames].map((name) => [name, null])),
      )
      userPropertyNames.clear()
    },

    async flush(): Promise<void> {
      // gtag.js batches and sends hits by itself (sendBeacon on page hide); it has no flush.
    },

    async updateConsent(settings: Ga4ConsentSettings): Promise<void> {
      const send = start()
      if (!send) return
      send('consent', 'update', { ...settings })
    },
  }
}

/** Default GA4 provider instance (lazy-initialized via Proxy on first method call). */
let _provider: AnalyticsProvider | null = null
/**
 * Lazy-initialized GA4 analytics provider singleton. It cannot receive options, so bonding it
 * as-is logs one warning naming VITE_GA4_MEASUREMENT_ID and does nothing: pass
 * `createProvider({ measurementId })` to `setProvider()` instead.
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
