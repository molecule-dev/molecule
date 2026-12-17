/**
 * Installs Google's gtag.js on the page: `window.dataLayer`, `window.gtag` and the async loader
 * script, the way Google's own snippet does, without an inline script.
 *
 * @module
 */

import type { GtagFunction } from './types.js'

/** The page globals the loader reads, present only in a browser. */
export interface BrowserPage {
  /** The page's `window`. */
  window: Window
  /** The page's `document`. */
  document: Document
}

/** What {@link installGtag} set up. */
export interface InstalledGtag {
  /** Sends one gtag.js command to the page's gtag. */
  gtag: GtagFunction
  /** `true` when this call defined `window.gtag`, so the caller still owes the `js` command. */
  defined: boolean
}

/** Options for {@link installGtag}. */
export interface InstallGtagOptions {
  /** The GA4 measurement ID appended to the loader URL as `?id=`. */
  measurementId: string
  /** Base URL of the gtag.js loader. */
  scriptUrl: string
  /** Content Security Policy nonce for the script element. */
  nonce?: string
  /**
   * Called when the loader script fails to load.
   *
   * @param src - The script URL that failed.
   */
  onScriptError: (src: string) => void
}

/**
 * Returns the page globals, or `undefined` outside a browser (server rendering, test runners).
 *
 * @returns The page's `window` and `document`, when both exist.
 */
export const getBrowserPage = (): BrowserPage | undefined => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return undefined
  return { window, document }
}

/**
 * Builds the gtag.js loader URL for a measurement ID.
 *
 * @param scriptUrl - Base URL of the loader; may already carry a query string.
 * @param measurementId - The GA4 measurement ID.
 * @returns `<scriptUrl>?id=<measurementId>` (or `&id=` after an existing query).
 */
export const buildScriptUrl = (scriptUrl: string, measurementId: string): string =>
  `${scriptUrl}${scriptUrl.includes('?') ? '&' : '?'}id=${encodeURIComponent(measurementId)}`

/** Appends the async loader script unless the page already has one with this exact URL. */
const addLoaderScript = (doc: Document, options: InstallGtagOptions): void => {
  const src = buildScriptUrl(options.scriptUrl, options.measurementId)
  const present = Array.from(doc.getElementsByTagName('script')).some(
    (script) => script.getAttribute('src') === src,
  )
  if (present) return
  const script = doc.createElement('script')
  script.async = true
  script.src = src
  if (options.nonce) script.nonce = options.nonce
  script.addEventListener('error', () => options.onScriptError(src))
  const parent = doc.head ?? doc.documentElement
  parent.appendChild(script)
}

/**
 * Prepares the page for gtag.js: keeps an existing `window.dataLayer` (or creates one), reuses
 * an existing `window.gtag` (from Google's snippet) or defines it, and adds the async loader
 * script once per URL. Returns `undefined` outside a browser.
 *
 * gtag.js reads only real `Arguments` objects from the data layer; a plain array pushed there is
 * silently ignored. The `window.gtag` defined here therefore pushes its own `arguments`, as
 * Google's snippet does: rest parameters cannot produce an `Arguments` object, and `valueOf()`
 * returns that object itself.
 *
 * @param options - Measurement ID, loader URL, CSP nonce and script error callback.
 * @returns The gtag function to send commands through, or `undefined` without a browser.
 */
export const installGtag = (options: InstallGtagOptions): InstalledGtag | undefined => {
  const page = getBrowserPage()
  if (!page) return undefined
  const win = page.window
  if (!Array.isArray(Reflect.get(win, 'dataLayer'))) Reflect.set(win, 'dataLayer', [])

  let defined = false
  if (typeof Reflect.get(win, 'gtag') !== 'function') {
    const gtag: GtagFunction = function (): void {
      const current: unknown = Reflect.get(win, 'dataLayer')
      const layer: unknown[] = Array.isArray(current) ? current : []
      if (layer !== current) Reflect.set(win, 'dataLayer', layer)
      layer.push(arguments.valueOf())
    }
    Reflect.set(win, 'gtag', gtag)
    defined = true
  }
  addLoaderScript(page.document, options)

  return {
    // Looked up per call, as code calling the global `gtag` does.
    gtag: (...command) => {
      const current: unknown = Reflect.get(win, 'gtag')
      if (typeof current === 'function') Reflect.apply(current, win, command)
    },
    defined,
  }
}
