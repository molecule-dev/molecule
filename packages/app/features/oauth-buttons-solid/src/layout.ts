/**
 * Layout-variant style payloads for `<OAuthButtons />`.
 *
 * The wired ClassMap (`cm.oauthButtonGroup`) supplies the row's gap,
 * width, padding, and brand-neutral chrome. This module only adds the
 * single CSS property each variant needs to flip its direction —
 * something the existing `cm.oauthButtonGroup` token does not express
 * and which would otherwise require modifying the ClassMap bond
 * package directly.
 *
 * Inline-style overrides are scoped to: `flex-direction`, `display`,
 * `grid-template-columns`, and `width: 100%` (vertical only). They never
 * collide with brand colors set via `getBrandStyle()` because they're
 * applied to the wrapper, not individual buttons.
 *
 * Style objects are in Solid's own format: kebab-case keys, because
 * Solid's style runtime applies each key with `setProperty`, which only
 * reads kebab-case property names.
 *
 * @module
 */

import type { JSX } from 'solid-js'

import type { OAuthButtonsLayout, OAuthLayoutOptions } from './types.js'

/**
 * Resolves the grid column count for a given provider count and layout options.
 * Icon-only rows pack up to 4 columns (2×4 for 8 providers); labeled rows cap
 * at 2 columns so provider names stay readable inside narrow auth forms.
 *
 * @param providerCount - Number of rendered provider buttons.
 * @param options - Optional label/column overrides.
 * @returns Positive integer column count clamped to `providerCount`.
 */
function resolveGridColumns(providerCount: number, options?: OAuthLayoutOptions): number {
  const maxColumns =
    options?.columns !== undefined && Number.isFinite(options.columns) && options.columns >= 1
      ? Math.floor(options.columns)
      : options?.showLabels
        ? 2
        : 4
  return Math.max(1, Math.min(providerCount, maxColumns))
}

/**
 * Returns the inline-style overlay applied on top of `cm.oauthButtonGroup`
 * for a given layout variant.
 *
 * @param layout - Selected layout variant.
 * @param providerCount - Number of buttons rendered (drives grid columns).
 * @param options - Optional label/column overrides for grid wrapping.
 * @returns Inline-style object to spread onto the wrapper element.
 */
export function getLayoutStyle(
  layout: OAuthButtonsLayout,
  providerCount: number,
  options?: OAuthLayoutOptions,
): JSX.CSSProperties {
  switch (layout) {
    case 'vertical':
      return { 'flex-direction': 'column', 'flex-wrap': 'nowrap' }
    case 'grid': {
      const columns = resolveGridColumns(providerCount, options)
      return {
        display: 'grid',
        'grid-template-columns': `repeat(${columns}, minmax(0, 1fr))`,
      }
    }
    case 'horizontal':
    default:
      if (providerCount > 4) {
        const columns = resolveGridColumns(providerCount, options)
        return {
          display: 'grid',
          'grid-template-columns': `repeat(${columns}, minmax(0, 1fr))`,
        }
      }
      return {}
  }
}

/**
 * Returns the inline-style overlay for an individual button in a given
 * layout. In `'vertical'` mode each button stretches to fill the column.
 *
 * @param layout - Selected layout variant.
 * @returns Inline-style object to spread onto the button element.
 */
export function getButtonLayoutStyle(layout: OAuthButtonsLayout): JSX.CSSProperties {
  if (layout === 'vertical') return { width: '100%' }
  return {}
}
