/**
 * Google Analytics 4 app analytics types for molecule.dev.
 *
 * @module
 */

import type { AnalyticsProvider } from '@molecule/app-analytics'

export type {
  AnalyticsEvent,
  AnalyticsPageView,
  AnalyticsProvider,
  AnalyticsUserProps,
} from '@molecule/app-analytics'

/** A Google consent mode state for one storage type. */
export type Ga4ConsentState = 'granted' | 'denied'

/**
 * Google consent mode settings, passed to `gtag('consent', 'default' | 'update', settings)`
 * unchanged. Keys use Google's own names so values copied from Google's consent mode docs work
 * as written.
 */
export interface Ga4ConsentSettings {
  /** Cookies for advertising (Google Ads, Floodlight). */
  ad_storage?: Ga4ConsentState
  /** Whether user data may be sent to Google for advertising. */
  ad_user_data?: Ga4ConsentState
  /** Whether data may be used for personalized advertising (remarketing). */
  ad_personalization?: Ga4ConsentState
  /** Cookies for analytics (the `_ga` client ID cookie). */
  analytics_storage?: Ga4ConsentState
  /** Storage that supports site functionality, such as language settings. */
  functionality_storage?: Ga4ConsentState
  /** Storage for personalization, such as video recommendations. */
  personalization_storage?: Ga4ConsentState
  /** Storage for security, such as authentication and fraud prevention. */
  security_storage?: Ga4ConsentState
  /** Milliseconds gtag.js waits for a consent `update` before it sends the first hits. */
  wait_for_update?: number
  /** ISO 3166-2 region codes this default applies to (`['DE', 'US-CA']`). */
  region?: string[]
}

/**
 * The gtag.js commands this provider issues. A page's own `window.gtag` (from Google's
 * snippet) accepts every one of them, so it can be passed as {@link Ga4Options.gtag}.
 */
export type GtagCommand =
  | [command: 'js', date: Date]
  | [command: 'config', measurementId: string, config: Record<string, unknown>]
  | [command: 'set', params: Record<string, unknown>]
  | [command: 'set', target: 'user_properties', properties: Record<string, unknown>]
  | [command: 'event', eventName: string, params: Record<string, unknown>]
  | [command: 'consent', mode: 'default' | 'update', settings: Ga4ConsentSettings]

/** A function that receives gtag.js commands, such as the page's `window.gtag`. */
export type GtagFunction = (...command: GtagCommand) => void

/**
 * Options for creating a Google Analytics 4 provider.
 */
export interface Ga4Options {
  /**
   * The GA4 web data stream's measurement ID, `G-` followed by letters and digits (Admin →
   * Data streams → your web stream). Canonical source: `import.meta.env.VITE_GA4_MEASUREMENT_ID`.
   * Without a valid ID the provider warns once and does nothing.
   */
  measurementId?: string
  /**
   * Base URL of the gtag.js loader. Defaults to {@link GA4_DEFAULT_SCRIPT_URL}; set it to a
   * first-party path when you serve gtag.js through your own domain or a server-side tagging
   * container. `?id=<measurementId>` is appended.
   */
  scriptUrl?: string
  /**
   * URL of a server-side Google Tag Manager container. gtag.js then sends hits there instead
   * of to Google directly (the `server_container_url` config field).
   */
  serverContainerUrl?: string
  /**
   * Send every gtag.js command to this function instead of `window.gtag`. When set, the
   * provider never creates `window.dataLayer` and never adds the gtag.js script: the function
   * owns delivery (a page that already loads gtag.js itself, Partytown, or a test spy).
   */
  gtag?: GtagFunction
  /**
   * Consent mode defaults, sent with `gtag('consent', 'default', …)` BEFORE the measurement ID
   * is configured. Call the provider's `updateConsent()` once the visitor chooses.
   */
  consent?: Ga4ConsentSettings
  /** Allow Google signals (cross-device data from signed-in Google accounts). Default `false`. */
  allowGoogleSignals?: boolean
  /** Allow data to be used for ad personalization. Default `false`. */
  allowAdPersonalizationSignals?: boolean
  /**
   * Show this browser's events in GA4 DebugView. Only `true` is sent: GA4 treats a
   * `debug_mode` field of any value, `false` included, as debug traffic.
   */
  debug?: boolean
  /** Content Security Policy nonce set on the gtag.js script element this provider adds. */
  nonce?: string
}

/**
 * A Google Analytics 4 provider: every {@link AnalyticsProvider} method plus consent updates.
 */
export interface Ga4Provider extends AnalyticsProvider {
  /**
   * Sets the user property `company` and records GA4's recommended `join_group` event.
   *
   * @param groupId - The group identifier.
   * @param traits - Traits sent as `join_group` event parameters.
   */
  group(groupId: string, traits?: Record<string, unknown>): Promise<void>
  /** Clears the user ID and user properties and starts a new anonymous client ID. */
  reset(): Promise<void>
  /** Resolves at once: gtag.js sends its batches by itself and has no flush command. */
  flush(): Promise<void>
  /**
   * Applies the visitor's consent choice with `gtag('consent', 'update', settings)`.
   *
   * @param settings - The consent states to change.
   */
  updateConsent(settings: Ga4ConsentSettings): Promise<void>
}
