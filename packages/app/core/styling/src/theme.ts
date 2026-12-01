/**
 * Theme-to-CSS conversion utilities.
 *
 * @module
 */

import { camelToKebab } from './utilities.js'

type TokenKey = string | number

/** A token scale can use named keys declared by an interface, such as ThemeColors. */
type Tokens<Key extends TokenKey> = Record<Key, string | number>

/**
 * Maps a Molecule theme to CSS custom properties. Each scale can use string or
 * numeric token names. Token values must be strings or numbers.
 *
 * @example
 * ```typescript
 * import { lightTheme } from '@molecule/app-theme'
 * import { themeToCSS } from '@molecule/app-styling'
 *
 * for (const [name, value] of Object.entries(themeToCSS(lightTheme))) {
 *   document.documentElement.style.setProperty(name, value)
 * }
 * ```
 *
 * @param theme - A theme object with colors, spacing, typography, borderRadius, and shadows.
 * @returns A flat record of CSS custom properties (e.g. `{ '--color-primary': '#3b82f6' }`).
 */
export const themeToCSS = <
  Color extends TokenKey,
  Spacing extends TokenKey,
  FontSize extends TokenKey,
  Radius extends TokenKey,
  Shadow extends TokenKey,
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
