/**
 * Decides when an event must not be sent: outside a browser, on a local page, from an automated
 * browser, or for a visitor who asked not to be tracked.
 *
 * @module
 */

import type { PlausibleIgnoreReason, PlausibleOptions } from './types.js'

/**
 * The key of Plausible's own self-exclusion flag: a visitor who sets it to `'true'` in
 * `localStorage` is skipped by Plausible's script. This package never reads storage itself; to
 * honor the flag, read it from the storage your app uses in the `optOut` option.
 */
export const PLAUSIBLE_OPT_OUT_KEY = 'plausible_ignore'

/** The hostnames Plausible's own script treats as a local page. */
const LOCAL_HOSTNAME = /^localhost$|^127(\.[0-9]+){0,2}\.[0-9]+$|^\[::1?\]$/

/**
 * Whether the visitor's browser has Do-Not-Track turned on. Reads the standard
 * `navigator.doNotTrack` and the two older spellings some browsers used.
 *
 * @returns `true` when the browser sends the Do-Not-Track signal; `false` outside a browser.
 */
export const isDoNotTrackEnabled = (): boolean => {
  const signals: unknown[] = [Reflect.get(globalThis, 'doNotTrack')]
  if (typeof navigator !== 'undefined') {
    signals.push(navigator.doNotTrack, Reflect.get(navigator, 'msDoNotTrack'))
  }
  return signals.some((signal) => signal === '1' || signal === 'yes')
}

/**
 * Why an event from the current page would not be sent, by the checks that need no waiting:
 * no browser page, a local page or an automated browser (both lifted by `trackLocalhost`), and
 * Do-Not-Track (lifted by `respectDoNotTrack: false`). The `optOut` option is checked by the
 * provider, per event.
 *
 * @param options - The provider's `trackLocalhost` and `respectDoNotTrack` options.
 * @returns The reason events are skipped here, or `undefined` when they are sent.
 */
export const getIgnoreReason = (
  options: Pick<PlausibleOptions, 'trackLocalhost' | 'respectDoNotTrack'> = {},
): PlausibleIgnoreReason | undefined => {
  if (typeof location === 'undefined') return 'no-browser'
  if (!options.trackLocalhost) {
    if (LOCAL_HOSTNAME.test(location.hostname) || location.protocol === 'file:') return 'localhost'
    if (typeof navigator !== 'undefined' && navigator.webdriver === true) return 'automation'
  }
  if (options.respectDoNotTrack !== false && isDoNotTrackEnabled()) return 'do-not-track'
  return undefined
}
