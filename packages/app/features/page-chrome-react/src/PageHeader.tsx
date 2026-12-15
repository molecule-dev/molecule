import type { JSX, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link PageHeader}. */
export interface PageHeaderProps {
  /** Primary heading (usually `t('...')`; optional when composing with `children`). */
  title?: ReactNode
  /** Optional subheading rendered below the title. */
  subtitle?: ReactNode
  /** Optional leading icon next to the title. */
  icon?: ReactNode
  /** Optional breadcrumb trail rendered above the title row. */
  breadcrumbs?: ReactNode
  /** Right-aligned actions (buttons, menus, etc.). */
  actions?: ReactNode
  /** Optional meta row rendered below the title/subtitle (status chips, timestamps, etc.). */
  meta?: ReactNode
  /** Composable children (e.g. `<PageHeaderRow>`, `<PageHeaderTitle>`, `<PageHeaderActions>`). */
  children?: ReactNode
  /**
   * Title emphasis level. Both values resolve their weight through
   * `cm.fontWeight(...)`, so the class is a real, theme-scanned utility.
   * - `'normal'` (default) — 3xl `cm.fontWeight('bold')`, for general /
   *   reusable list-page headers.
   * - `'extrabold'` — the larger 4xl `cm.fontWeight('extrabold')` dashboard
   *   treatment (`font-extrabold` is safelisted by `@molecule/app-ui-tailwind`'s
   *   base.css, so it always generates).
   */
  emphasis?: 'normal' | 'extrabold'
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
  /** Extra classes on the outer wrapper. */
  className?: string
}

/** Props for {@link PageHeaderRow}. */
export interface PageHeaderRowProps {
  /** Row contents (heading group on the left, actions on the right). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link PageHeaderHeading}. */
export interface PageHeaderHeadingProps {
  /** Leading icon and title/subtitle stack. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link PageHeaderTitle}. */
export interface PageHeaderTitleProps {
  /** Title emphasis level. Defaults to `'normal'`. */
  emphasis?: 'normal' | 'extrabold'
  /** Heading content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link PageHeaderSubtitle}. */
export interface PageHeaderSubtitleProps {
  /** Subheading text or nodes. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link PageHeaderActions}. */
export interface PageHeaderActionsProps {
  /** Action controls (buttons, menus). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link PageHeaderMeta}. */
export interface PageHeaderMetaProps {
  /** Metadata chips, timestamps, or status badges. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Two-column main row for composing a {@link PageHeader}.
 *
 * @param props - Component props (see {@link PageHeaderRowProps}).
 * @returns The rendered row.
 */
export function PageHeaderRow({ children, className, dataMolId }: PageHeaderRowProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(cm.flex({ justify: 'between', align: 'start', gap: 'md' }), className)}
    >
      {children}
    </Box>
  )
}

/**
 * Leading icon + title group for composing a {@link PageHeaderRow}.
 *
 * @param props - Component props (see {@link PageHeaderHeadingProps}).
 * @returns The rendered heading group.
 */
export function PageHeaderHeading({
  children,
  className,
  dataMolId,
}: PageHeaderHeadingProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)}
    >
      {children}
    </Box>
  )
}

/**
 * Primary heading (`<h1>`) for composing a {@link PageHeader}.
 *
 * @param props - Component props (see {@link PageHeaderTitleProps}).
 * @returns The rendered heading.
 */
export function PageHeaderTitle({
  emphasis = 'normal',
  children,
  className,
  dataMolId,
}: PageHeaderTitleProps): JSX.Element {
  const cm = getClassMap()
  const titleClass =
    emphasis === 'extrabold'
      ? cm.cn(cm.textSize('4xl'), cm.fontWeight('extrabold'), className)
      : cm.cn(cm.textSize('3xl'), cm.fontWeight('bold'), className)
  return (
    <Text as="h1" data-mol-id={dataMolId} className={titleClass}>
      {children}
    </Text>
  )
}

/**
 * Supporting subheading paragraph for composing a {@link PageHeader}.
 *
 * @param props - Component props (see {@link PageHeaderSubtitleProps}).
 * @returns The rendered subtitle.
 */
export function PageHeaderSubtitle({
  children,
  className,
  dataMolId,
}: PageHeaderSubtitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text as="p" data-mol-id={dataMolId} className={cm.cn(cm.textSize('base'), className)}>
      {children}
    </Text>
  )
}

/**
 * Right-aligned actions cluster for composing a {@link PageHeader}.
 *
 * @param props - Component props (see {@link PageHeaderActionsProps}).
 * @returns The rendered actions wrapper.
 */
export function PageHeaderActions({
  children,
  className,
  dataMolId,
}: PageHeaderActionsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)}
    >
      {children}
    </Box>
  )
}

/**
 * Metadata row for composing a {@link PageHeader}.
 *
 * @param props - Component props (see {@link PageHeaderMetaProps}).
 * @returns The rendered meta row.
 */
export function PageHeaderMeta({
  children,
  className,
  dataMolId,
}: PageHeaderMetaProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), className)}
    >
      {children}
    </Box>
  )
}

/**
 * Standard page-top header with optional breadcrumbs, leading icon,
 * title / subtitle pair, meta row, and right-aligned actions.
 *
 * Layout: breadcrumbs, then a two-column row with title+subtitle on the
 * left and actions on the right, then optional meta.
 * @param props - Component props (see {@link PageHeaderProps}).
 */
export function PageHeader({
  title: titleProp,
  subtitle: subtitleProp,
  icon: iconProp,
  breadcrumbs: breadcrumbsProp,
  actions: actionsProp,
  meta: metaProp,
  children,
  emphasis = 'normal',
  dataMolId,
  className,
}: PageHeaderProps): JSX.Element {
  const title = slot(titleProp)
  const subtitle = slot(subtitleProp)
  const icon = slot(iconProp)
  const breadcrumbs = slot(breadcrumbsProp)
  const actions = slot(actionsProp)
  const meta = slot(metaProp)
  const extraChildren = slot(children)
  const hasLegacy =
    breadcrumbs !== undefined ||
    icon !== undefined ||
    title !== undefined ||
    subtitle !== undefined ||
    actions !== undefined ||
    meta !== undefined
  const showLegacy = hasLegacy || extraChildren === undefined
  const cm = getClassMap()
  const titleClass =
    emphasis === 'extrabold'
      ? cm.cn(cm.textSize('4xl'), cm.fontWeight('extrabold'))
      : cm.cn(cm.textSize('3xl'), cm.fontWeight('bold'))
  return (
    <Box as="header" data-mol-id={dataMolId} className={cm.cn(cm.stack(3), className)}>
      {showLegacy && (
        <>
          {breadcrumbs}
          <Box as="div" className={cm.flex({ justify: 'between', align: 'start', gap: 'md' })}>
            <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
              {icon}
              <Box as="div" className={cm.stack(1 as const)}>
                <Text as="h1" className={titleClass}>
                  {title}
                </Text>
                {subtitle && (
                  <Text as="p" className={cm.textSize('base')}>
                    {subtitle}
                  </Text>
                )}
              </Box>
            </Box>
            {actions && (
              <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
                {actions}
              </Box>
            )}
          </Box>
          {meta && (
            <Box as="div" className={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}>
              {meta}
            </Box>
          )}
        </>
      )}
      {extraChildren}
    </Box>
  )
}
