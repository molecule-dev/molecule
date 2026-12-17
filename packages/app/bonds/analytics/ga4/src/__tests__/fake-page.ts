/**
 * A minimal browser page for tests: `window`, `document`, `location` and the script elements
 * the gtag.js loader adds, installed with `vi.stubGlobal`.
 *
 * @module
 */

import { vi } from 'vitest'

/** A script element as the loader uses it. */
export class FakeScript {
  async = false
  src = ''
  nonce = ''
  readonly listeners = new Map<string, () => void>()

  /**
   * Reads an attribute; only `src` exists.
   *
   * @param name - The attribute name.
   * @returns The attribute value, or `null`.
   */
  getAttribute(name: string): string | null {
    return name === 'src' ? this.src : null
  }

  /**
   * Records an event listener.
   *
   * @param type - The event type.
   * @param listener - The listener.
   */
  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, listener)
  }

  /**
   * Fires the recorded listener for an event type.
   *
   * @param type - The event type.
   */
  fire(type: string): void {
    this.listeners.get(type)?.()
  }
}

/** The installed fake page. */
export interface FakePage {
  /** The stubbed `window`. */
  window: Record<string, unknown> & { location: { href: string } }
  /** The stubbed `document`. */
  document: { referrer: string; title: string }
  /** Script elements in the page, in insertion order. */
  scripts: FakeScript[]
  /**
   * Changes the URL the way `history.pushState` does.
   *
   * @param href - The new URL.
   */
  navigate(href: string): void
  /**
   * The data layer's entries as plain arrays.
   *
   * @returns Each pushed command's arguments.
   */
  commands(): unknown[][]
  /**
   * The raw data layer entries.
   *
   * @returns The pushed values, unconverted.
   */
  entries(): unknown[]
}

/** Options for {@link installFakePage}. */
export interface FakePageOptions {
  /** The page URL. */
  href?: string
  /** `document.referrer`. */
  referrer?: string
  /** `document.title`. */
  title?: string
  /** Script elements already in the page (a snippet in index.html). */
  scripts?: FakeScript[]
}

/**
 * Stubs `window` and `document` globals with a minimal page. Undo with `vi.unstubAllGlobals()`.
 *
 * @param options - URL, referrer, title and pre-existing scripts.
 * @returns The fake page and helpers to inspect it.
 */
export const installFakePage = (options: FakePageOptions = {}): FakePage => {
  const scripts = [...(options.scripts ?? [])]
  const location = { href: options.href ?? 'https://app.example.test/' }
  const parent = {
    appendChild: (element: FakeScript): FakeScript => {
      scripts.push(element)
      return element
    },
  }
  const document = {
    referrer: options.referrer ?? '',
    title: options.title ?? 'App',
    head: parent,
    documentElement: parent,
    getElementsByTagName: (tag: string): FakeScript[] => (tag === 'script' ? [...scripts] : []),
    createElement: (): FakeScript => new FakeScript(),
  }
  const window: Record<string, unknown> & { location: { href: string } } = { location, document }
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', document)
  const entries = (): unknown[] => {
    const layer = window.dataLayer
    return Array.isArray(layer) ? layer : []
  }
  return {
    window,
    document,
    scripts,
    navigate: (href) => {
      location.href = href
    },
    entries,
    commands: () => entries().map((entry) => Array.from(entry as ArrayLike<unknown>)),
  }
}
