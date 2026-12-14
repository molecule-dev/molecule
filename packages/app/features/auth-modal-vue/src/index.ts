/**
 * `@molecule/app-auth-modal-vue` — the shared in-app login / signup /
 * upgrade flow. Mount {@link AuthModalMount} ONCE inside the app's
 * providers (where the `@molecule/app-vue` auth composables work) and every
 * in-app `/login` / `/signup` link opens the {@link AuthModal} instead of
 * navigating, while `/pricing` / `/billing` links open the upgrade flow in
 * a new tab (session auto-refreshes when the user returns) — no
 * navigation, no reload, no lost work. OAuth runs in a popup
 * (`loginViaPopup`), so social login never navigates the host either.
 *
 * @example
 * ```ts
 * import { createApp, defineComponent, h } from 'vue'
 * import { AuthModalMount } from '@molecule/app-auth-modal-vue'
 * import { oauthConfig } from './config.js'
 *
 * // Once, inside the app's providers (e.g. in App.ts):
 * const App = defineComponent({
 *   setup() {
 *     return () => h(AuthModalMount, { oauthConfig, onAuthenticated: () => claimGuestWork() })
 *   },
 * })
 * // Every plain <a href="/login">, <a href="/signup">, <a href="/pricing">
 * // anywhere in the app is now intercepted — no other wiring needed.
 *
 * createApp(App).mount('#app')
 * ```
 *
 * @remarks
 * Interception is capture-phase on `document` and matches plain
 * left-clicks on `<a href>` whose resolved pathname is in `authPaths`
 * (default `/login`, `/signup`) or `upgradePaths` (default `/pricing`,
 * `/billing`) — modifier/middle clicks still navigate normally, and
 * non-anchor buttons that call `navigate()` are NOT intercepted. Hosts
 * that render pricing in-place pass `onUpgradeIntercept` and own that UI
 * + the post-upgrade session refresh. `AuthModalMount` must render inside
 * the app's auth/HTTP providers (it calls `useAuth`), and the standalone
 * `/login` & `/signup` pages should stay routed — they are the fallback
 * for modifier clicks and deep links. App-specific extras (stash a guest
 * id, claim guest work, invalidate usage) go in `onBeforeAuth` /
 * `onAuthenticated`. The modal's `auth.modal.*` strings are homed in the
 * `@molecule/app-locales-common` bond (79 languages), alongside the
 * `auth.login.*` / `auth.signup.*` keys the modal also renders.
 *
 * If the signup API requires a human-verification challenge (Turnstile /
 * hCaptcha), pass BOTH `captchaSlot` (the widget, rendered in the signup
 * form — as a prop or a same-named slot) and `captchaSolved` (which gates
 * the submit). Rendering the widget on the standalone `/signup` page alone
 * is NOT enough: this modal is what a `/signup` link actually opens, so the
 * in-app signup would POST with no token and the API would answer "complete
 * the verification challenge" while no challenge is on screen. Login is not
 * gated, so the slot is unmounted in login mode.
 *
 * @module
 */

export * from './AuthModal.js'
export * from './AuthModalMount.js'
export {
  type AuthModalMode,
  authModeForHref,
  DEFAULT_AUTH_PATHS,
  DEFAULT_UPGRADE_PATHS,
  upgradePathForHref,
} from './cta-intercept.js'
