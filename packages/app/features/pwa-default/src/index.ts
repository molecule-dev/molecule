/**
 * `@molecule/app-pwa-default` — drop-in PWA service worker registration
 * with update banner, multi-tab coordination, i18n-localized labels, and a
 * framework-agnostic install-prompt controller (`beforeinstallprompt` / `appinstalled`).
 *
 * Apps' `src/pwa.ts` shrinks from 147 lines to a 1-line re-export, and any UI
 * framework (React, Vue, Svelte, Solid, Angular, or vanilla JS) can wire an
 * install button with `subscribeInstallPrompt`, `getInstallPromptState`, and
 * `promptInstall` without hand-writing `beforeinstallprompt` plumbing.
 *
 * @example
 * ```ts
 * // If your Vite config does not inject registration, call it at app startup.
 * import {
 *   getInstallPromptState,
 *   promptInstall,
 *   registerPWA,
 *   subscribeInstallPrompt,
 * } from '@molecule/app-pwa-default'
 *
 * registerPWA()
 * subscribeInstallPrompt((state) => {
 *   if (state.canInstall) void promptInstall()
 * })
 * ```
 *
 * @remarks
 * `registerPWA` is Vite-only: it imports the `virtual:pwa-register` module that
 * vite-plugin-pwa generates, so the `VitePWA()` plugin MUST be configured in
 * vite.config.ts (molecule scaffolds do this) — without it importing the root
 * entry does not resolve and the build fails. The install-prompt controller has
 * zero Vite virtual imports and is also available from the
 * `@molecule/app-pwa-default/install-prompt` subpath for tests and non-Vite
 * environments. Framework-agnostic at runtime: the update banner is plain DOM
 * (no React), themed via the app's
 * `--color-surface/--color-border/--color-foreground/--color-success` CSS
 * variables. Banner labels use the `pwa.update`, `pwa.updateAvailable`, and
 * `pwa.updating` keys from `@molecule/app-locales-common` — load that bond's
 * translations before the banner can appear, or the raw keys are shown.
 * Beside the headline the banner shows one line on what the update brings
 * (`getUpdateSummary()` from `@molecule/app-version`: the change itself when there
 * is one, else counts such as "3 new features and 2 bugs fixed"). It needs the
 * build's `release-notes.json`, which `@molecule/app-vite-config-default` writes;
 * without it the banner shows the headline alone.
 * Molecule's Vite configs inject registration into production builds. Each
 * browser tab sets up the worker once even when existing startup code also
 * calls `registerPWA()`. `registerPWA()` eagerly initializes the shared
 * install-prompt listener in top-level browser windows (both dev and
 * production); dev servers, iframes (including the IDE preview), and server
 * rendering skip service-worker registration.
 *
 * @module
 */

export * from './installPrompt.js'
export * from './registerPWA.js'
