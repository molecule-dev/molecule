/**
 * Theme-to-CSS conversion utilities.
 *
 * @module
 */

import { camelToKebab } from './utilities.js'

/** A token scale can use named keys declared by an interface, such as ThemeColors. */
type Tokens<Key extends string> = Record<Key, string | number>

/**
 * Maps a molecule theme to CSS custom properties.
 *
 * @example
 * ```typescript
 * const cssVars = themeToCSS(theme)
 * // Use in style attribute or inject into :root
 * ```
 *
 * @param theme - A theme object with colors, spacing, typography, borderRadius, and shadows.
 * @returns A flat record of CSS custom properties (e.g. `{ '--color-primary': '#3b82f6' }`).
 */
export const themeToCSS = <
  Color extends string,
  Spacing extends string,
  FontSize extends string,
  Radius extends string,
  Shadow extends string,
>(theme: {
  colors: Tokens<Color>
  spacing: Tokens<Spacing>
  typography: { fontSize: Tokens<FontSize> }
  borderRadius: Tokens<Radius>
  shadows: Tokens<Shadow>
}): Record<string, string> => {
  const vars: Record<string, string> = {}

  // Colors
  for (const [key, value] of Object.entries(theme.colors)) {
    vars[`--color-${camelToKebab(key)}`] = String(value)
  }

  // Spacing
  for (const [key, value] of Object.entries(theme.spacing)) {
    vars[`--spacing-${key}`] = String(value)
  }

  // Typography
  for (const [key, value] of Object.entries(theme.typography.fontSize)) {
    vars[`--font-size-${key}`] = String(value)
  }

  // Border radius
  for (const [key, value] of Object.entries(theme.borderRadius)) {
    vars[`--radius-${key}`] = String(value)
  }

  // Shadows
  for (const [key, value] of Object.entries(theme.shadows)) {
    vars[`--shadow-${key}`] = String(value)
  }

  return vars
}
