import type { JSX, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box, GlyphIcon, Text } from '@molecule/app-ui-react/elements'

/**
 * Auth-page brand header — a centered `<div>` wrapper holding a
 * gradient chip + wordmark + tagline.
 *
 * Composable by `children`: drop in `<AuthBrandHeaderChip>`,
 * `<AuthBrandHeaderWordmark>`, `<AuthBrandHeaderTagline>` — or any
 * bespoke nodes — as children. When `children` is omitted, the
 * `appName` / `tagline` / `icon` preset props render the default
 * chip + wordmark + tagline (the shape 38 flagship apps already use).
 *
 * @module
 */

/**
 * The gradient material-symbols chip shown above the wordmark.
 */
export interface AuthBrandHeaderChipProps {
  /** Material-symbol icon name shown inside the chip. */
  icon: string
  /**
   * CSS background value for the chip — typically a `linear-gradient(...)`.
   * Falls back to the wired ClassMap's `bg-primary` token when omitted, so
   * the chip's white icon glyph always has a colored backdrop.
   */
  chipGradient?: string
  /** Chip corner shape. `'round'` = `rounded-full`, `'square'` = `rounded-2xl`. */
  chipShape?: 'round' | 'square'
  /** Extra classes appended to the chip. */
  className?: string
  /** Content rendered inside the chip after its icon (a badge, an overlay, …). */
  children?: ReactNode
}

/**
 * Renders the gradient material-symbols chip shown above the wordmark. Content
 * passed as children renders inside the chip after its icon.
 */
export function AuthBrandHeaderChip({
  icon,
  chipGradient,
  chipShape = 'round',
  className,
  children,
}: AuthBrandHeaderChipProps): JSX.Element {
  const cm = getClassMap()
  // When no `chipGradient` is supplied, fall back to `bg-primary` so the
  // white icon glyph always has a colored backdrop. Without this, apps
  // whose shims pass only `icon` (no gradient) render an invisible white
  // glyph on the white card surface.
  const chipClass = cm.cn(
    cm.w(12),
    cm.h(12),
    chipShape === 'round' ? cm.roundedFull : '',
    cm.flex({ align: 'center', justify: 'center' }),
    cm.sp('mb', 2),
    chipShape === 'square' ? cm.authBrandHeaderChipSquare : '',
    chipGradient ? '' : cm.bgPrimary,
    cm.authBrandHeaderChipShadow,
    className,
  )
  return (
    <Box
      as="div"
      className={chipClass}
      webStyle={chipGradient ? { background: chipGradient } : undefined}
    >
      <GlyphIcon
        name={icon}
        className={cm.cn(cm.textSize('3xl'), cm.authBrandHeaderChipIcon)}
        filled
        aria-hidden
      />
      {children}
    </Box>
  )
}

/**
 * The wordmark heading (defaults to `<h1>`). Pass the brand name (or bespoke
 * accented nodes) as children; `as` switches the tag (e.g. `'span'` or `'p'`
 * when the page already renders its own `<h1>`), `className` appends to the
 * default `4xl` extra-bold treatment, and `color` sets an inline color.
 */
export interface AuthBrandHeaderWordmarkProps {
  children: ReactNode
  /** HTML element to render for the wordmark. Defaults to `'h1'`. */
  as?: 'h1' | 'h2' | 'p' | 'span'
  /** Inline color for the wordmark element. */
  color?: string
  /** Extra classes appended to the default wordmark chrome. */
  className?: string
}

/**
 * Renders the wordmark element (default `<h1>`) with optional inline color and extra classes.
 */
export function AuthBrandHeaderWordmark({
  children,
  as = 'h1',
  color,
  className,
}: AuthBrandHeaderWordmarkProps): JSX.Element {
  const cm = getClassMap()
  // Default to `text-on-surface` so the wordmark renders with the
  // correct contrast in both light and dark themes when the parent
  // hasn't propagated a text color. Apps that supply `color` (inline
  // style) or override via `className` still win — the cm.cn call
  // appends `className` last.
  return (
    <Text
      as={as}
      className={cm.cn(cm.textSize('4xl'), cm.authBrandHeaderWordmark, className)}
      webStyle={color ? { color } : undefined}
    >
      {children}
    </Text>
  )
}

/**
 * The tagline `<p>`. Pass the tagline text as children; `className`
 * appends to the default small muted treatment.
 */
export interface AuthBrandHeaderTaglineProps {
  children: ReactNode
  /** Extra classes appended to the default tagline `<p>` chrome. */
  className?: string
}

/**
 * Renders the tagline `<p>` with a muted style and optional extra classes.
 */
export function AuthBrandHeaderTagline({
  children,
  className,
}: AuthBrandHeaderTaglineProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="p"
      className={cm.cn(
        cm.textSize('sm'),
        cm.fontWeight('medium'),
        cm.authBrandHeaderTagline,
        className,
      )}
    >
      {children}
    </Text>
  )
}

/**
 * Props for {@link AuthBrandHeader}.
 *
 * Pass `children` to compose the header from `<AuthBrandHeaderChip>` /
 * `<AuthBrandHeaderWordmark>` / `<AuthBrandHeaderTagline>` (or bespoke
 * nodes). Omit `children` to use preset mode — the `appName` /
 * `tagline` / `icon` props render the default chip + wordmark + tagline.
 */
export interface AuthBrandHeaderProps {
  /**
   * Composed header content. When set, the preset props below are
   * ignored and `children` renders inside the centered wrapper `<div>`.
   */
  children?: ReactNode
  /** Extra classes appended to the wrapper `<div>`. */
  className?: string
  // --- preset mode (used only when `children` is omitted) ---
  /** Brand name for the default wordmark. */
  appName?: string
  /** Tagline for the default tagline line. */
  tagline?: string
  /** Material-symbol icon name for the default chip (omit for no chip). */
  icon?: string
  /** CSS background for the default chip. */
  chipGradient?: string
  /** Default chip corner shape. */
  chipShape?: 'round' | 'square'
  /** Inline color for the default wordmark element. */
  wordmarkColor?: string
  /** HTML element for the default wordmark. Defaults to `'h1'`. */
  wordmarkAs?: 'h1' | 'h2' | 'p' | 'span'
}

/**
 * Centered auth-page brand header supporting both composable children and preset mode.
 */
export function AuthBrandHeader({
  children: childrenProp,
  className,
  appName,
  tagline,
  icon,
  chipGradient,
  chipShape,
  wordmarkColor,
  wordmarkAs,
}: AuthBrandHeaderProps): JSX.Element {
  const children = slot(childrenProp)
  const cm = getClassMap()
  const { t } = useTranslation()

  return (
    // A `<div>`, not `<header>` — several hosts render their own top bar on
    // auth screens; a second `<header>` here reads as a duplicated app bar.
    // This block is brand intro content, not a banner.
    <Box
      as="div"
      className={cm.cn(cm.flex({ direction: 'col', align: 'center', gap: 'sm' }), className)}
    >
      {children ?? (
        <>
          {icon ? (
            <AuthBrandHeaderChip icon={icon} chipGradient={chipGradient} chipShape={chipShape} />
          ) : null}
          <AuthBrandHeaderWordmark as={wordmarkAs} color={wordmarkColor}>
            {t(
              'authBrandHeader.appName',
              { appName: appName ?? '' },
              { defaultValue: '{{appName}}' },
            )}
          </AuthBrandHeaderWordmark>
          {tagline?.trim() ? (
            <AuthBrandHeaderTagline>
              {t('authBrandHeader.tagline', { tagline }, { defaultValue: '{{tagline}}' })}
            </AuthBrandHeaderTagline>
          ) : null}
        </>
      )}
    </Box>
  )
}

export default AuthBrandHeader
