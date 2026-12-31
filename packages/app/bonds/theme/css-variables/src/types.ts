/**
 * Configuration types for the CSS variables theme provider.
 *
 * @module
 */

import type { Theme } from '@molecule/app-theme'

/**
 * Minimal storage adapter for theme persistence. Compatible with
 * localStorage, sessionStorage, or any custom implementation
 * (e.g., React Native AsyncStorage wrapper, SSR no-op).
 */
export interface ThemeStorageAdapter {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/**
 * How theme CSS custom properties are delivered to the document when
 * `applyToDocument` is `true`.
 *
 * - `'external'`: updates `data-{prefix}-theme`, `data-{prefix}-mode`, and calls
 *   `applyMode()` without injecting any inline `<style>` element. Use this in
 *   production apps that ship compiled or external CSS (for example via
 *   `generateThemesCSS()` or `theme.css`) under a strict `style-src 'self'` CSP.
 * - `'nonce'`: generates the `:where()` stylesheet and assigns `style.nonce`
 *   (from `nonce`, `<meta name="csp-nonce">`, or an existing `style[nonce]`)
 *   before inserting the `<style>` tag into `<head>`. When no nonce is available,
 *   no `<style>` tag is injected so strict CSP is never violated.
 * - `'runtime'`: injects and updates the zero-specificity `:where()` `<style>`
 *   element in `<head>` directly at runtime (default when `strategy`,
 *   `applyStyleSheet: false`, and `nonce` are omitted).
 */
export type CSSVariablesThemeStrategy = 'external' | 'nonce' | 'runtime'

/**
 * Configuration for css variables theme.
 */
export interface CSSVariablesThemeConfig {
  /** Available themes. */
  themes: Theme[]
  /** Name of the default theme to use. */
  defaultTheme?: string
  /** CSS variable prefix (default: 'mol'). */
  prefix?: string
  /**
   * Whether to apply theme state to the document root (default: `true`).
   * When `false`, the provider never mutates the DOM on initialization,
   * `setTheme()`, `toggleMode()`, or OS color-scheme changes.
   */
  applyToDocument?: boolean
  /**
   * Stylesheet injection strategy used when `applyToDocument` is `true`.
   * Defaults to `'external'` when `applyStyleSheet` is `false`, `'nonce'` when
   * `nonce` is provided, and `'runtime'` otherwise.
   */
  strategy?: CSSVariablesThemeStrategy
  /**
   * Convenience toggle for inline `<style>` injection when `strategy` is not
   * explicitly set. Passing `false` selects the `'external'` strategy so the
   * provider updates `data-{prefix}-theme`, `data-{prefix}-mode`, and
   * `applyMode()` without injecting any `<style>` element. Defaults to `true`.
   */
  applyStyleSheet?: boolean
  /**
   * Content-Security-Policy nonce assigned to `style.nonce` before inserting
   * the `<style>` tag into `<head>` (used with `strategy: 'nonce'`, or selects
   * `'nonce'` when `strategy` is omitted). When `strategy: 'nonce'` is set and
   * `nonce` is omitted, the provider also checks `<meta name="csp-nonce">` and
   * any existing `style[nonce]` element in the document.
   */
  nonce?: string
  /**
   * Key for persisting the selected theme name across reloads. When `storage`
   * is omitted, persistence falls back to `window.localStorage` in browser
   * environments; in SSR / non-browser environments persistence is skipped.
   */
  persistKey?: string
  /**
   * Storage adapter for persisting theme preference. Optional: when omitted
   * and `persistKey` is set, `window.localStorage` is used when available.
   * Provide an adapter for React Native (AsyncStorage wrapper) or custom stores.
   */
  storage?: ThemeStorageAdapter
  /**
   * With no persisted choice, start on the theme whose `mode` matches the
   * OS preference (`prefers-color-scheme`) instead of `defaultTheme`.
   * Browser-only: a render without a window (a server or build-time
   * prerender) starts on `defaultTheme`, which `getServerTheme()` reports
   * so a hydrating client renders the markup it was sent before switching.
   * Default: false.
   */
  systemDefault?: boolean
}
