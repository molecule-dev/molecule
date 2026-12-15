import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link RelatedItemsCardHeader}. */
export interface RelatedItemsCardHeaderProps {
  /** Content of the header row. */
  children?: ReactNode
  /** Extra classes on the header row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link RelatedItemsCardHeading}. */
export interface RelatedItemsCardHeadingProps {
  /** Content of the heading group (e.g. icon and title). */
  children?: ReactNode
  /** Extra classes on the heading group. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link RelatedItemsCardTitle}. */
export interface RelatedItemsCardTitleProps {
  /** Content of the card title heading. */
  children?: ReactNode
  /** Extra classes on the title heading. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link RelatedItemsCardActions}. */
export interface RelatedItemsCardActionsProps {
  /** Content of the header actions group. */
  children?: ReactNode
  /** Extra classes on the header actions group. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link RelatedItemsCardList}. */
export interface RelatedItemsCardListProps {
  /** List items inside the card list. */
  children?: ReactNode
  /** Extra classes on the list element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link RelatedItemsCardItem}. */
export interface RelatedItemsCardItemProps {
  /** Content of a single related item row. */
  children?: ReactNode
  /** Extra classes on the list item element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link RelatedItemsCardEmpty}. */
export interface RelatedItemsCardEmptyProps {
  /** Content of the empty state region. */
  children?: ReactNode
  /** Extra classes on the empty state region. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Header row for a related items card's heading group and actions.
 * @param props - Header content and styling.
 * @returns The rendered header row.
 */
export function RelatedItemsCardHeader({
  children,
  className,
  dataMolId,
}: RelatedItemsCardHeaderProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="header"
      className={cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Group for the card's leading icon and title.
 * @param props - Heading content and styling.
 * @returns The rendered heading group.
 */
export function RelatedItemsCardHeading({
  children,
  className,
  dataMolId,
}: RelatedItemsCardHeadingProps): JSX.Element {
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
 * Title heading inside a related items card.
 * @param props - Title content and styling.
 * @returns The rendered title heading.
 */
export function RelatedItemsCardTitle({
  children,
  className,
  dataMolId,
}: RelatedItemsCardTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h3"
      className={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/**
 * Right-aligned group for header actions and links.
 * @param props - Actions content and styling.
 * @returns The rendered actions group.
 */
export function RelatedItemsCardActions({
  children,
  className,
  dataMolId,
}: RelatedItemsCardActionsProps): JSX.Element {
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
 * Stacked list container for related items.
 * @param props - List items and styling.
 * @returns The rendered list element.
 */
export function RelatedItemsCardList({
  children,
  className,
  dataMolId,
}: RelatedItemsCardListProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="ul" className={cm.cn(cm.stack(2), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Single item row inside a {@link RelatedItemsCardList}.
 * @param props - Row content and styling.
 * @returns The rendered list item.
 */
export function RelatedItemsCardItem({
  children,
  className,
  dataMolId,
}: RelatedItemsCardItemProps): JSX.Element {
  const cm = getClassMap()
  const cls = cm.cn(className) || undefined
  return (
    <Box as="li" className={cls} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Empty state container inside a related items card.
 * @param props - Empty state content and styling.
 * @returns The rendered empty state region.
 */
export function RelatedItemsCardEmpty({
  children,
  className,
  dataMolId,
}: RelatedItemsCardEmptyProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}
