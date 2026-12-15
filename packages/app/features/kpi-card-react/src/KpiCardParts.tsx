import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

interface KpiCardRegionProps {
  /** Content of the region. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link KpiCardHeader}. */
export type KpiCardHeaderProps = KpiCardRegionProps
/** Props for {@link KpiCardHeading}. */
export type KpiCardHeadingProps = KpiCardRegionProps
/** Props for {@link KpiCardIcon}. */
export type KpiCardIconProps = KpiCardRegionProps
/** Props for {@link KpiCardActions}. */
export type KpiCardActionsProps = KpiCardRegionProps
/** Props for {@link KpiCardFooter}. */
export type KpiCardFooterProps = KpiCardRegionProps
/** Props for {@link KpiCardSubtitle}. */
export type KpiCardSubtitleProps = KpiCardRegionProps

/** Props for {@link KpiCardTitle}. */
export interface KpiCardTitleProps extends KpiCardRegionProps {
  /** Use the compact uppercase label style. */
  upperLabel?: boolean
}

/** Props for {@link KpiCardValue}. */
export interface KpiCardValueProps extends KpiCardRegionProps {
  /** Render the primary value in extrabold weight. */
  emphasizeValue?: boolean
}

/**
 * Header row for a metric label and actions.
 * @param props - Header content and styling.
 * @returns The rendered header row.
 */
export function KpiCardHeader({ children, className, dataMolId }: KpiCardHeaderProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Group for the metric icon and title.
 * @param props - Heading content and styling.
 * @returns The rendered heading group.
 */
export function KpiCardHeading({
  children,
  className,
  dataMolId,
}: KpiCardHeadingProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Container for a leading metric icon.
 * @param props - Icon content and styling.
 * @returns The rendered icon container.
 */
export function KpiCardIcon({ children, className, dataMolId }: KpiCardIconProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="span" className={cm.cn(cm.shrink0, className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Label for the metric.
 * @param props - Title content and styling.
 * @returns The rendered title.
 */
export function KpiCardTitle({
  children,
  className,
  dataMolId,
  upperLabel,
}: KpiCardTitleProps): JSX.Element {
  const cm = getClassMap()
  const labelClass = upperLabel
    ? cm.cn(cm.textSize('xs'), cm.fontWeight('bold'), cm.kpiCardTitleUppercase)
    : cm.cn(cm.textSize('sm'), cm.fontWeight('medium'))
  return (
    <Text as="span" className={cm.cn(labelClass, className)} data-mol-id={dataMolId}>
      {children}
    </Text>
  )
}

/**
 * Group for the card's actions.
 * @param props - Actions content and styling.
 * @returns The rendered actions group.
 */
export function KpiCardActions({
  children,
  className,
  dataMolId,
}: KpiCardActionsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Primary metric value.
 * @param props - Value content and styling.
 * @returns The rendered value.
 */
export function KpiCardValue({
  children,
  className,
  dataMolId,
  emphasizeValue,
}: KpiCardValueProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(
        cm.textSize('3xl'),
        cm.fontWeight(emphasizeValue ? 'extrabold' : 'bold'),
        className,
      )}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Footer row for trend and supporting text.
 * @param props - Footer content and styling.
 * @returns The rendered footer row.
 */
export function KpiCardFooter({ children, className, dataMolId }: KpiCardFooterProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Supporting text for the metric.
 * @param props - Subtitle content and styling.
 * @returns The rendered subtitle.
 */
export function KpiCardSubtitle({
  children,
  className,
  dataMolId,
}: KpiCardSubtitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text as="span" className={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
      {children}
    </Text>
  )
}
