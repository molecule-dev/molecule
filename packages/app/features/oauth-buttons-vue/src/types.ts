/**
 * Public types for `@molecule/app-oauth-buttons-vue`.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

import type { OAuthProviderId } from '@molecule/app-oauth-logos-vue'

export type { OAuthProviderId }

/** Layout variants for the OAuth button row. */
export type OAuthButtonsLayout = 'horizontal' | 'vertical' | 'grid'

/** Options controlling how `<OAuthButtons />` computes its grid columns. */
export interface OAuthLayoutOptions {
  /** When true, text labels are rendered beside each logo (uses 2 columns so labels fit). */
  showLabels?: boolean
  /** Explicit positive integer cap on grid columns (overrides the 4/2 default). */
  columns?: number
}

/**
 * Props accepted by `<OAuthButtons />`.
 *
 * At runtime the two callback props are Vue listeners: `onSelect` and
 * `onSuccess` bind to the declared `select` / `success` emits, so a
 * caller passes them as props (`:on-select="…"` / `@select="…"`) and
 * the component invokes them through those listeners.
 */
export interface OAuthButtonsProps {
  /**
   * Ordered list of provider ids to render.
   *
   * Typically the `string[]` from `useOAuth(config).providers`. Known
   * canonical ids (e.g. `'google'`, `'github'` — see `OAuthProviderId`)
   * get their brand logo + localized label; unknown ids fall through to
   * a synthesized label and a ClassMap-neutral button, so any string is
   * safe to pass.
   */
  providers: string[]
  /**
   * Optional click handler. Called with the provider id when the user
   * activates a button.
   *
   * If omitted, buttons render as plain `<button type="button">` with no
   * default behavior — host apps wire the handler (typically calling
   * `redirect(provider)` from `useOAuth(...)` or an auth bond's inline
   * `signInWithProvider(provider)`).
   *
   * May be sync or async. A fire-and-navigate `redirect` returns `void`;
   * an inline flow (popup / PKCE / an auth bond that settles the session
   * in place) returns a `Promise` that resolves when the handshake
   * completes — in that case `onSuccess(provider)` fires on resolve.
   */
  onSelect?: (provider: string) => void | Promise<unknown>
  /**
   * Called with the provider id when the OAuth handshake completes
   * successfully — but ONLY when `onSelect` returns a `Promise` that
   * resolves (an inline / popup / PKCE flow, e.g. an auth bond's
   * `signInWithProvider` that settles the session in place). The
   * component awaits that promise and invokes `onSuccess` on resolve.
   *
   * A full-page `redirect(provider)` onSelect returns `void` and
   * navigates away, so there is nothing to await and `onSuccess` does
   * NOT fire — that flow's completion is observed on the callback page by
   * `useOAuth(config).onSuccess` instead. A rejected handshake also does
   * not fire it.
   */
  onSuccess?: (provider: string) => void
  /**
   * Layout variant. Defaults to `'horizontal'`.
   *
   * - `'horizontal'`: single flex row up to 4 providers; wraps into a uniform
   *   grid above 4 providers (4 columns icon-only, 2 columns with labels).
   * - `'vertical'`: stacked column (one button per line).
   * - `'grid'`: uniform CSS grid — up to 4 columns icon-only (2×4 for 8
   *   providers) and up to 2 columns when `showLabels` is true.
   */
  layout?: OAuthButtonsLayout
  /**
   * Optional positive integer cap on grid columns when `layout='grid'` (or when
   * `layout='horizontal'` wraps past 4 providers). Defaults to `4` for
   * icon-only buttons and `2` when `showLabels` is true.
   */
  columns?: number
  /** Icon size in pixels. Defaults to 30. */
  iconSize?: number
  /** Logo color mode — `'brand'` (default, official multi-color) or `'mono'`. */
  iconMode?: 'brand' | 'mono'
  /**
   * When true, paint each button with its provider's brand-spec
   * background/foreground colors (Google white, GitHub `#24292f`, etc.)
   * via inline `style`. Defaults to `false` — buttons stay
   * ClassMap-neutral so the row is visually uniform.
   *
   * Independent of `iconMode`: `iconMode` controls the *logo's* color
   * rendering, `brandButtons` controls the *button surface*.
   */
  brandButtons?: boolean
  /**
   * When true, render the localized provider label text next to the
   * logo (e.g. `"Continue with GitHub"`). Defaults to `false` (icon-only
   * pixel-identical row across providers).
   */
  showLabels?: boolean
  /** Optional composable children rendered inside the button-group element. */
  children?: VNodeChild
  /** Extra class composed onto the button-group element. */
  className?: string
}

/**
 * Props accepted by `<OAuthDivider />` — the "or continue with" rule
 * rendered above an OAuth button row.
 */
export interface OAuthDividerProps {
  /**
   * i18n key for the divider label. Defaults to `'oauth.orContinueWith'`.
   */
  labelKey?: string
  /**
   * Fallback divider text if the i18n key is missing. Defaults to
   * `'or continue with'`.
   */
  labelDefault?: string
  /** Optional composable children rendered inside the divider. */
  children?: VNodeChild
  /** Extra class composed onto the divider wrapper. */
  className?: string
}
