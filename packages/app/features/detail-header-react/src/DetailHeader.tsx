import type { JSX, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link DetailHeader}. */
export interface DetailHeaderProps {
  /** Primary heading. Optional when composing custom `children`. */
  title?: ReactNode
  /** Optional subtitle shown below the title. */
  subtitle?: ReactNode
  /** Optional leading avatar / icon / logo. */
  leading?: ReactNode
  /** Optional status indicator (e.g. `<StatusBadge>` or `<StatusPill>`). */
  status?: ReactNode
  /** Right-aligned actions. */
  actions?: ReactNode
  /** Optional metadata row rendered below the main row (chips / secondary fields). */
  meta?: ReactNode
  /** Optional search slot (rendered to the left of the actions). */
  search?: ReactNode
  /** Whether to render with a sticky-top style (position: sticky). */
  sticky?: boolean
  /** Composed header content (e.g. {@link DetailHeaderMain}, {@link DetailHeaderTitle}, {@link DetailHeaderSubtitle}, {@link DetailHeaderActions}, {@link DetailHeaderMeta}). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DetailHeaderMain}. */
export interface DetailHeaderMainProps {
  /** Main row content. */
  children?: ReactNode
  /** Extra classes on the main row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DetailHeaderTitle}. */
export interface DetailHeaderTitleProps {
  /** Heading content. */
  children?: ReactNode
  /** Extra classes on the `<h1>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DetailHeaderSubtitle}. */
export interface DetailHeaderSubtitleProps {
  /** Subtitle content. */
  children?: ReactNode
  /** Extra classes on the `<p>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DetailHeaderActions}. */
export interface DetailHeaderActionsProps {
  /** Action controls (search, buttons, menus). */
  children?: ReactNode
  /** Extra classes on the actions group. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DetailHeaderMeta}. */
export interface DetailHeaderMetaProps {
  /** Metadata chips or secondary fields. */
  children?: ReactNode
  /** Extra classes on the meta row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Top flex row for a composed {@link DetailHeader}.
 * @param props - Component props (see {@link DetailHeaderMainProps}).
 */
export function DetailHeaderMain({
  children,
  className,
  dataMolId,
}: DetailHeaderMainProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(
        cm.flex({ justify: 'between', align: 'center', gap: 'md', wrap: 'wrap' }),
        className,
      )}
    >
      {children}
    </Box>
  )
}

/**
 * Primary heading for a composed {@link DetailHeader}.
 * @param props - Component props (see {@link DetailHeaderTitleProps}).
 */
export function DetailHeaderTitle({
  children,
  className,
  dataMolId,
}: DetailHeaderTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h1"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('2xl'), cm.fontWeight('bold'), className)}
    >
      {children}
    </Text>
  )
}

/**
 * Subtitle paragraph for a composed {@link DetailHeader}.
 * @param props - Component props (see {@link DetailHeaderSubtitleProps}).
 */
export function DetailHeaderSubtitle({
  children,
  className,
  dataMolId,
}: DetailHeaderSubtitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text as="p" data-mol-id={dataMolId} className={cm.cn(cm.textSize('sm'), className)}>
      {children}
    </Text>
  )
}

/**
 * Action controls group for a composed {@link DetailHeader}.
 * @param props - Component props (see {@link DetailHeaderActionsProps}).
 */
export function DetailHeaderActions({
  children,
  className,
  dataMolId,
}: DetailHeaderActionsProps): JSX.Element {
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
 * Metadata / chips row for a composed {@link DetailHeader}.
 * @param props - Component props (see {@link DetailHeaderMetaProps}).
 */
export function DetailHeaderMeta({
  children,
  className,
  dataMolId,
}: DetailHeaderMetaProps): JSX.Element {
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
 * Header row for a detail page — leading slot + title/subtitle + status +
 * actions, with optional meta row and search slot.
 *
 * Different from `<PageHeader>` (used at the top of list/index pages)
 * in prioritising status + search + stickiness.
 * @param props - Component props (see {@link DetailHeaderProps}).
 */
export function DetailHeader({
  title,
  subtitle: subtitleProp,
  leading,
  status,
  actions,
  meta: metaProp,
  search,
  sticky,
  children,
  className,
  dataMolId,
}: DetailHeaderProps): JSX.Element {
  const subtitle = slot(subtitleProp)
  const meta = slot(metaProp)
  const cm = getClassMap()
  const hasMainRow =
    title !== undefined ||
    subtitleProp !== undefined ||
    leading !== undefined ||
    status !== undefined ||
    search !== undefined ||
    actions !== undefined
  return (
    <Box
      as="header"
      data-mol-id={dataMolId}
      className={cm.cn(cm.stack(2), className)}
      webStyle={sticky ? { position: 'sticky', top: 0, zIndex: 10 } : undefined}
    >
      {hasMainRow && (
        <Box
          as="div"
          className={cm.flex({ justify: 'between', align: 'center', gap: 'md', wrap: 'wrap' })}
        >
          <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
            {leading}
            <Box as="div" className={cm.stack(1 as const)}>
              <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
                <Text as="h1" className={cm.cn(cm.textSize('2xl'), cm.fontWeight('bold'))}>
                  {title}
                </Text>
                {status}
              </Box>
              {subtitle && (
                <Text as="p" className={cm.textSize('sm')}>
                  {subtitle}
                </Text>
              )}
            </Box>
          </Box>
          <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
            {search}
            {actions}
          </Box>
        </Box>
      )}
      {meta && (
        <Box as="div" className={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}>
          {meta}
        </Box>
      )}
      {children}
    </Box>
  )
}
