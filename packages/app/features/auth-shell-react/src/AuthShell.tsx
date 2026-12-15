import type { JSX, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import type { StorageProvider } from '@molecule/app-storage'
import {
  type BoxProps,
  type ForwardedElementProps,
  getClassMap,
  type WebStyle,
} from '@molecule/app-ui'
import { Box, GlyphIcon, Link, Text } from '@molecule/app-ui-react/elements'

import { AuthFormStateProvider } from './AuthFormStateProvider.js'

/**
 * Outer full-screen container — centered Flex, padded, with optional
 * absolute-positioned background decoration child.
 *
 * Compose with `<AuthShellCard>` (and friends) inside.
 */
export interface AuthShellContainerProps {
  children: ReactNode
  /** Optional CSS background applied to the container. */
  style?: WebStyle
  /** Optional extra className appended after defaults. */
  className?: string
  /** Layout direction. Defaults to centered-Flex; pass `'column'` for a vertical stack (top-bar / main / footer). */
  layout?: 'centered' | 'column'
}

/**
 * Full-screen container with centered-flex or column layout and optional background decoration support.
 */
export function AuthShellContainer({
  children,
  style,
  className,
  layout = 'centered',
}: AuthShellContainerProps): JSX.Element {
  const cm = getClassMap()
  const base =
    layout === 'column'
      ? cm.cn(cm.flex({ direction: 'col' }), cm.minH('screen'), cm.authShellContainer)
      : cm.cn(
          cm.flex({ align: 'center', justify: 'center' }),
          cm.minH('screen'),
          cm.sp('p', 6),
          cm.authShellContainer,
        )
  return (
    <Box as="div" className={cm.cn(base, className)} webStyle={style}>
      {children}
    </Box>
  )
}

/**
 * Props for {@link AuthShellDecoration}.
 */
export interface AuthShellDecorationProps {
  /** Background decoration elements. */
  children?: ReactNode
  /** Optional extra className appended after defaults. */
  className?: string
}

/**
 * Absolute-positioned background decoration layer — orbs, mesh gradients,
 * radial glows. Children render inside a `pointer-events-none absolute
 * inset-0 -z-10 overflow-hidden` wrapper.
 */
export function AuthShellDecoration({
  children,
  className,
}: AuthShellDecorationProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.authShellDecoration, className)}>
      {children}
    </Box>
  )
}

/**
 * The centered glassmorphic card surface. Layout (flex column + padding)
 * is fixed; the visible surface (rounded / bg / border / shadow) is the
 * default glass treatment, replaceable per-app via `surfaceClassName`.
 *
 * Pass `outerClassName` to override the outer `<main>` width / max-width
 * constraint (default `max-w-md`).
 */
export interface AuthShellCardProps {
  children: ReactNode
  /** Override the default glass surface (rounded + bg + border + shadow). */
  surfaceClassName?: string
  /** Extra layout classes to append (after flex/padding defaults). */
  className?: string
  /** Override the outer `<main>` wrapper classes (defaults to `cm.w('full') max-w-md relative z-10`). */
  outerClassName?: string
  /** data-mol-id pass-through for E2E selectors. */
  dataMolId?: string
  style?: WebStyle
}

/**
 * Centered glassmorphic card surface with fixed flex-column layout and configurable surface treatment.
 */
export function AuthShellCard({
  children,
  surfaceClassName,
  className,
  outerClassName,
  dataMolId,
  style,
}: AuthShellCardProps): JSX.Element {
  const cm = getClassMap()
  const outer = outerClassName ?? cm.cn(cm.w('full'), cm.authShellCardOuter)
  return (
    <Box as="main" className={outer}>
      <Box
        as="div"
        className={cm.cn(
          cm.flex({ direction: 'col', gap: 'lg' }),
          cm.sp('p', 8),
          surfaceClassName ?? cm.authShellCardSurface,
          className,
        )}
        webStyle={style}
        data-mol-id={dataMolId}
      >
        {children}
      </Box>
    </Box>
  )
}

/**
 * Heading block — optional eyebrow + h1 + optional subheading. All centered.
 */
export interface AuthShellHeadingProps {
  heading?: string
  subheading?: string
  /** Optional small uppercase tag rendered above the heading. */
  eyebrow?: string
  /** Optional override for the h1 className (e.g. custom font-family). */
  headingClassName?: string
  /** Optional override for the h1 style. */
  headingStyle?: WebStyle
  /** Optional extra className appended to the header wrapper. */
  className?: string
  /** Optional additional or custom content rendered inside the header block. */
  children?: ReactNode
}

/**
 * Centered heading block with optional eyebrow tag, h1 title, and subheading paragraph.
 */
export function AuthShellHeading({
  heading,
  subheading,
  eyebrow,
  headingClassName,
  headingStyle,
  className,
  children,
}: AuthShellHeadingProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="header"
      className={cm.cn(cm.flex({ direction: 'col', align: 'center', gap: 'xs' }), className)}
    >
      {eyebrow ? (
        <Text
          as="span"
          className={cm.cn(cm.textSize('xs'), cm.fontWeight('bold'), cm.authShellHeadingEyebrow)}
        >
          {eyebrow}
        </Text>
      ) : null}
      {heading !== undefined ? (
        <Text
          as="h1"
          className={cm.cn(
            cm.textSize('2xl'),
            cm.fontWeight('bold'),
            cm.authShellHeadingTitle,
            headingClassName,
          )}
          webStyle={headingStyle}
        >
          {heading}
        </Text>
      ) : null}
      {subheading ? (
        <Text as="p" className={cm.cn(cm.textSize('sm'), cm.authShellHeadingSub)}>
          {subheading}
        </Text>
      ) : null}
      {children}
    </Box>
  )
}

/**
 * Props for {@link AuthShellFooter}.
 */
export interface AuthShellFooterProps {
  /** Footer content. */
  children?: ReactNode
  /** Optional extra className appended after defaults. */
  className?: string
}

/**
 * Footer inside the card — small text with a top border.
 */
export function AuthShellFooter({ children, className }: AuthShellFooterProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="footer"
      className={cm.cn(cm.textCenter, cm.textSize('sm'), cm.authShellFooter, className)}
    >
      {children}
    </Box>
  )
}

/**
 * "Back to home" link (or custom destination) rendered below the card.
 */
export interface AuthShellBackLinkProps {
  to?: string
  /** Translated label override; falls back to `auth.backHome` → "Back to home" when absent, empty or blank. */
  label?: string
  /** Optional custom link content replacing the default label. */
  children?: ReactNode
  /** Optional extra className appended to the outer paragraph wrapper. */
  className?: string
}

/**
 * Back-navigation link rendered below the card, defaulting to "Back to home" via i18n.
 */
export function AuthShellBackLink({
  to = '/',
  label,
  children,
  className,
}: AuthShellBackLinkProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const customContent = slot(children)
  return (
    <Box
      as="p"
      className={cm.cn(
        cm.textCenter,
        cm.textSize('xs'),
        cm.sp('mt', 6),
        cm.authShellBackLink,
        className,
      )}
    >
      <Link
        className={cm.cn(cm.flex({ align: 'center', gap: 'xs' }), cm.authShellBackLinkAnchor)}
        to={to}
      >
        {/* The Material Symbols ligature name paints a glyph, not text — hidden
            from the accessibility tree so the link's accessible name is its
            `t()` label alone. */}
        <GlyphIcon
          name="arrow_back"
          className={undefined}
          style={{ fontSize: 14 }}
          aria-hidden="true"
        />
        {customContent ??
          (label?.trim() ? label : t('auth.backHome', undefined, { defaultValue: 'Back to home' }))}
      </Link>
    </Box>
  )
}

type AuthShellWrapperProps = ForwardedElementProps<BoxProps<ReactNode>, 'children' | 'className'>

/**
 * Outer frame for the two-column "decorated brand panel + card" auth
 * layout — the dominant shape across the fleet's polished auth pages.
 *
 * A `min-h-screen` vertical stack: compose an `<AuthShellSplitRow>` (the
 * brand-panel + card-column row) as a child, and optionally a site
 * `<Footer />` after it. The row flexes to fill, so the footer sits at
 * the bottom.
 *
 * Provides only the structural concern (`flex-col` + `min-h-screen`).
 * Background, text color, and font are per-app — pass them via
 * `className`.
 */
export interface AuthShellSplitProps extends AuthShellWrapperProps {
  children: ReactNode
  /** Cosmetic classes (background, text color, font) for the outer container. */
  className?: string
}

/**
 * Outer min-h-screen flex-col frame for the two-column brand-panel + card auth layout.
 */
export function AuthShellSplit({ children, className, ...rest }: AuthShellSplitProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      className={cm.cn(cm.flex({ direction: 'col' }), cm.minH('screen'), className)}
      {...rest}
      as="div"
    >
      {children}
    </Box>
  )
}

/**
 * The vertically-flexed two-column row inside `<AuthShellSplit>` —
 * compose `<AuthShellPanel>` and `<AuthShellCardColumn>` as its
 * children. Split out from `<AuthShellSplit>` so a site `<Footer />`
 * can sit below the row as a sibling child rather than a slot prop.
 *
 * Provides only the `flex-1` vertical fill (so the row stretches and
 * any sibling footer sits at the bottom). The two-column layout itself
 * is the caller's choice — pass `className` with `cm.flex({})` for a
 * flex row or `cm.grid({ cols: 2 })` (or a custom grid template) so the
 * primitive never fights a grid-based shell.
 */
export interface AuthShellSplitRowProps extends AuthShellWrapperProps {
  children: ReactNode
  /**
   * Layout classes for the row — typically `cm.flex({})` or
   * `cm.grid({ cols: 2 })`. Appended after the `flex-1` vertical fill.
   */
  className?: string
}

/**
 * Vertically-filling flex-1 row inside AuthShellSplit that holds the brand panel and card column.
 */
export function AuthShellSplitRow({
  children,
  className,
  ...rest
}: AuthShellSplitRowProps): JSX.Element {
  const cm = getClassMap()
  // `<main>` — the row is the auth page's primary content landmark.
  return (
    <Box className={cm.cn(cm.flex1, className)} {...rest} as="main">
      {children}
    </Box>
  )
}

/**
 * A decorative `<aside>` that collapses on mobile (`hidden lg:flex`, the
 * one universally-shared concern) — the brand-panel half of
 * `<AuthShellSplit>`, or the decorative column of any grid-based auth
 * layout. Fill it with the app's bespoke decoration, wordmark, social
 * proof, etc. Pass `className` for width ratio, padding, gradient, and
 * positioning; extra props (`style`, `aria-*`, `data-*`) pass through to
 * the `<aside>`.
 */
export interface AuthShellPanelProps extends AuthShellWrapperProps {
  children: ReactNode
  /** Cosmetic classes — width ratio, padding, gradient, positioning. */
  className?: string
}

/**
 * Decorative aside that collapses on mobile (hidden lg:flex) for the brand-panel half of a split auth layout.
 */
export function AuthShellPanel({ children, className, ...rest }: AuthShellPanelProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box className={cm.cn(cm.authShellPanel, className)} {...rest} as="aside">
      {children}
    </Box>
  )
}

/**
 * A `<section>` (or `<main>`, via `as`) that centers its children on
 * both axes — the form-card half of `<AuthShellSplit>`, or the centered
 * content column of a header / main / footer stacked auth layout.
 * Provides only the `flex` centering; pass `className` for width ratio,
 * padding, and `flex-1`.
 */
export interface AuthShellCardColumnProps extends AuthShellWrapperProps {
  children: ReactNode
  /** Cosmetic classes — width ratio, padding. */
  className?: string
  /**
   * Element to render. Defaults to `'section'`; pass `'main'` when the
   * card column is the auth page's primary content landmark — i.e. the
   * shell is not already wrapped in `<AuthShellSplitRow>` (which is
   * itself a `<main>`, so nesting another would be invalid).
   */
  as?: 'section' | 'main'
}

/**
 * Centered-flex section or main column for the form-card half of a split or stacked auth layout.
 */
export function AuthShellCardColumn({
  children,
  className,
  as = 'section',
  ...rest
}: AuthShellCardColumnProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      className={cm.cn(
        cm.flex({ direction: 'col', align: 'center', justify: 'center' }),
        // min-w-0: this element is a flex item of the auth row. The default
        // min-width:auto makes it refuse to shrink below the form's min-content
        // width, so a wide form pushes the whole page past the viewport on
        // mobile (a 24-87px horizontal overflow). min-w-0 lets it shrink; the
        // card's own max-w-* still caps its width.
        cm.minW(0),
        className,
      )}
      {...rest}
      as={as}
    >
      {children}
    </Box>
  )
}

/**
 * Convenience preset for the most common layout: centered glass card
 * with optional decoration, brand panel, heading, body, footer, and a
 * "Back to home" link below the card. Equivalent to manually composing
 * `<AuthShellContainer>` + `<AuthShellDecoration>` + `<AuthShellCard>`
 * + `<AuthShellHeading>` + `<AuthShellFooter>` + `<AuthShellBackLink>`.
 *
 * For the two-column "brand panel + card" shape, use `<AuthShellSplit>`
 * + `<AuthShellPanel>` + `<AuthShellCardColumn>` instead.
 */
export interface AuthShellProps {
  heading?: string
  subheading?: string
  children?: ReactNode
  footer?: ReactNode
  brand?: ReactNode
  decoration?: ReactNode
  backTo?: string
  showBackLink?: boolean
  /** Optional extra className appended to the outer container. */
  className?: string
  /**
   * Storage provider backing the cross-view auth form persistence
   * (email shared across Login/Signup/Forgot/Reset, cleared on success).
   * Defaults to a process-shared in-memory store; inject
   * `createSessionStorageProvider()` from
   * `@molecule/app-storage-localstorage` for tab-scoped persistence. The
   * shell renders an `<AuthFormStateProvider>`, so forms inside read it
   * via `useAuthFormStateContext()`.
   */
  formStateStorage?: StorageProvider
  /** Storage key for the persisted auth form state. */
  formStateKey?: string
}

/**
 * Convenience preset composing container, decoration, card, heading, footer, and back-link into a single component.
 *
 * Wraps its content in an `<AuthFormStateProvider>` so every form
 * rendered inside inherits cross-view email persistence via
 * `useAuthFormStateContext()`.
 */
export function AuthShell({
  heading,
  subheading,
  children,
  footer: footerProp,
  brand,
  decoration: decorationProp,
  backTo = '/',
  showBackLink = true,
  className,
  formStateStorage,
  formStateKey,
}: AuthShellProps): JSX.Element {
  const footer = slot(footerProp)
  const decoration = slot(decorationProp)
  return (
    <AuthFormStateProvider storage={formStateStorage} storageKey={formStateKey}>
      <AuthShellContainer className={className}>
        {decoration ? <AuthShellDecoration>{decoration}</AuthShellDecoration> : null}
        <Box as="div">
          <AuthShellCard>
            {brand}
            {heading !== undefined || subheading !== undefined ? (
              <AuthShellHeading heading={heading} subheading={subheading} />
            ) : null}
            {children}
            {footer ? <AuthShellFooter>{footer}</AuthShellFooter> : null}
          </AuthShellCard>
          {showBackLink ? <AuthShellBackLink to={backTo} /> : null}
        </Box>
      </AuthShellContainer>
    </AuthFormStateProvider>
  )
}

export default AuthShell
