/**
 * Config-driven `<OAuthButtons providers={[...]} />` row for SolidJS — the
 * Solid counterpart of `@molecule/app-oauth-buttons-react`, with the same
 * export names, the same props (React names), and the same DOM for the same
 * input.
 *
 * Lifts the bespoke `OAuthButtons.tsx` re-implemented by every flagship
 * Login / Signup page today into a single composable component, building
 * on `@molecule/app-oauth-logos-solid` for the canonical brand marks.
 *
 * - `providers` accepts the canonical `OAuthProviderId[]` from
 *   `useOAuth(config).providers` (or any other source) — apps no
 *   longer need to map provider strings into bespoke button arrays.
 * - `onSelect(provider)` initiates the OAuth flow. Host apps typically
 *   pass `redirect` from `useOAuth(config)` or `signInWithProvider`
 *   from their auth bond.
 * - `layout` toggles `'horizontal' | 'vertical' | 'grid'` — icon-only
 *   buttons pack up to 4 columns (2×4 for 8 providers, including
 *   horizontal overflow past 4), while `showLabels` uses 2 columns (or
 *   pass `columns` to override).
 * - `brandButtons` opt-in paints each button with its provider's exact
 *   brand-spec background (`#fff` for Google, `#24292f` for GitHub,
 *   etc.) via inline `style` — those are provider-mandated color tokens
 *   ClassMap intentionally does not encode. It is independent of
 *   `iconMode` (logo color). Layout, padding, radius, and chrome all
 *   come from the wired ClassMap (`cm.oauthButtonGroup`,
 *   `cm.oauthButton`, `cm.oauthButtonIcon`).
 * - `<OAuthDivider>` is the composable "or continue with" rule — the
 *   config-driven `<OAuthButtons>` in `@molecule/app-auth-ui-solid`
 *   composes it above this row.
 *
 * Companion locale bond:
 * `@molecule/app-locales-oauth-buttons` (79 languages).
 *
 * @example
 * ```tsx
 * import { OAuthButtons } from '@molecule/app-oauth-buttons-solid'
 * import { useOAuth } from '@molecule/app-solid'
 * import { oauthConfig } from '../config'
 *
 * function LoginPage() {
 *   const { providers, redirect } = useOAuth(oauthConfig)
 *   return (
 *     <OAuthButtons
 *       providers={providers}
 *       onSelect={redirect}
 *       layout="grid"
 *       showLabels
 *     />
 *   )
 * }
 * ```
 *
 * @remarks
 * Rendering-only: this package draws the buttons; the OAuth handshake
 * itself — authorize redirect, and the callback/code-to-session
 * exchange on return — belongs to `useOAuth(config)` (which needs the
 * `@molecule/app-solid` Auth provider context) or your auth bond's
 * `signInWithProvider`. `onSuccess(provider)` fires only for an inline
 * `onSelect` that returns a `Promise` resolving on handshake completion
 * (popup / PKCE); a full-page `redirect` onSelect returns `void`, so
 * `onSuccess` does not fire and completion is observed by
 * `useOAuth(config).onSuccess` on the callback page instead. Requires a
 * wired ClassMap bond and a Solid `I18nProvider` ancestor —
 * `getClassMap()` and `useTranslation()` both throw before wiring.
 *
 * @module
 */

export * from './brand-styles.js'
export * from './labels.js'
export * from './layout.js'
export * from './OAuthButtons.jsx'
export * from './OAuthDivider.jsx'
export * from './types.js'
