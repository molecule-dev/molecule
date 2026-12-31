/**
 * CSS custom properties theme provider for molecule.dev.
 *
 * Provides a framework-agnostic ThemeProvider implementation that applies
 * theme tokens as CSS custom properties (variables) to the document root.
 * Works with any framework -- React, Vue, Svelte, Angular, Solid, or vanilla JS.
 *
 * @example
 * ```typescript
 * import {
 *   createCSSVariablesThemeProvider,
 *   lightTheme,
 *   darkTheme,
 * } from '@molecule/app-theme-css-variables'
 * import { setProvider } from '@molecule/app-theme'
 *
 * const provider = createCSSVariablesThemeProvider({
 *   themes: [lightTheme, darkTheme],
 *   defaultTheme: 'light',
 *   persistKey: 'molecule-theme',
 * })
 *
 * setProvider(provider)
 * ```
 *
 * Then use CSS variables in your stylesheets:
 * ```css
 * .button {
 *   background-color: var(--mol-color-primary);
 *   color: var(--mol-color-text-inverse);
 *   padding: var(--mol-spacing-sm) var(--mol-spacing-md);
 *   border-radius: var(--mol-radius-md);
 *   transition: background-color var(--mol-transition-fast);
 * }
 * ```
 *
 * @remarks
 * Recoloring a scaffolded app (where the palette actually lives):
 *
 * This bond writes `--mol-color-*` variables and toggles light/dark via a
 * `data-mol-mode` attribute. In `@molecule/app-ui-tailwind`'s `base.css` the
 * Tailwind `@theme` reads each core token as
 * `--color-primary: var(--mol-color-primary, <default>)`, so for a custom build
 * (no per-app `theme.css`) this bond's `Theme` objects are the palette: edit
 * `colors` here to recolor.
 *
 * Template-based apps ship `app/src/theme.css` that defines `--color-*` on
 * `:root` / `[data-mol-mode='dark']`. Those have the same `:root` specificity and
 * load last, so they override the `var(--mol-color-*)` reference and visible
 * colors come from `theme.css`. When `theme.css` defines colors, editing this
 * bond has no visible effect; recolor by editing `app/src/theme.css`. This bond
 * still drives light/dark mode. Precedence: `theme.css` > this bond > base
 * defaults.
 *
 * Production Content-Security-Policy (CSP) safety:
 *
 * Importing `@molecule/app-theme-css-variables` is side-effect-free: the default
 * `provider` initializes lazily on first consumption (`getTheme`, `setTheme`,
 * `toggleMode`, or `subscribe`), while `getServerTheme()` and `getThemes()`
 * never touch the DOM, storage, or `matchMedia`. For apps enforcing strict
 * `style-src 'self'` without `'unsafe-inline'`, either:
 * - Pass `strategy: 'external'` (or `applyStyleSheet: false`) to update
 *   `data-{prefix}-theme`, `data-{prefix}-mode`, and `applyMode()` with zero
 *   inline `<style>` tags, and emit compiled CSS at build time with
 *   `generateThemesCSS(themes, prefix)`.
 * - Or pass `strategy: 'nonce'` (with `nonce`, `<meta name="csp-nonce">`, or an
 *   existing `style[nonce]` element) so `style.nonce` and `style.textContent`
 *   are populated strictly before `<head>` insertion.
 * - Pass `applyToDocument: false` to keep all theme state in memory/storage with
 *   zero DOM mutations.
 *
 * A React Native (NativeWind) app has no `<html>` to set variables on: it uses
 * `@molecule/app-theme-nativewind`, which takes the same themes and repaints the
 * ClassMap's colours on a device.
 *
 * The provider also announces mode changes via `applyMode()` from
 * `@molecule/app-styling` (which toggles `.dark` on `<html>` when a Tailwind
 * bond is wired) alongside `data-mol-mode` so Tailwind `dark:` variants react
 * to theme toggles.
 *
 * @module
 */

export * from './provider.js'
export * from './themes.js'
export * from './types.js'
