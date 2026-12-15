import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link ProgressCardHeader}. */
export interface ProgressCardHeaderProps {
  /** Content of the header row. */
  children?: ReactNode
  /** Extra classes on the header row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ProgressCardHeading}. */
export interface ProgressCardHeadingProps {
  /** Content of the heading group. */
  children?: ReactNode
  /** Extra classes on the heading group. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ProgressCardTitle}. */
export interface ProgressCardTitleProps {
  /** Optional element id (e.g. for linking a `ProgressBar`'s `labelledBy`). */
  id?: string
  /** Content of the title heading. */
  children?: ReactNode
  /** Extra classes on the title heading. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ProgressCardDescription}. */
export interface ProgressCardDescriptionProps {
  /** Optional element id (e.g. for linking a `ProgressBar`'s `describedBy`). */
  id?: string
  /** Content of the description paragraph. */
  children?: ReactNode
  /** Extra classes on the description paragraph. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ProgressCardValue}. */
export interface ProgressCardValueProps {
  /** Content of the value display. */
  children?: ReactNode
  /** Extra classes on the value display. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ProgressCardFooter}. */
export interface ProgressCardFooterProps {
  /** Content of the footer row. */
  children?: ReactNode
  /** Extra classes on the footer row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Header row for a progress card's heading group and value display.
 * @param props - Header content and styling.
 * @returns The rendered header row.
 */
export function ProgressCardHeader({
  children,
  className,
  dataMolId,
}: ProgressCardHeaderProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ justify: 'between', align: 'start', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Group for the card's leading icon and title/description stack.
 * @param props - Heading content and styling.
 * @returns The rendered heading group.
 */
export function ProgressCardHeading({
  children,
  className,
  dataMolId,
}: ProgressCardHeadingProps): JSX.Element {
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
 * Title heading inside a progress card.
 * @param props - Title content, optional id, and styling.
 * @returns The rendered title heading.
 */
export function ProgressCardTitle({
  id,
  children,
  className,
  dataMolId,
}: ProgressCardTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h3"
      id={id}
      className={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/**
 * Supporting description below the title inside a progress card.
 * @param props - Description content, optional id, and styling.
 * @returns The rendered description paragraph.
 */
export function ProgressCardDescription({
  id,
  children,
  className,
  dataMolId,
}: ProgressCardDescriptionProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text as="p" id={id} className={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
      {children}
    </Text>
  )
}

/**
 * Value display on the right side of a progress card header.
 * @param props - Value content and styling.
 * @returns The rendered value span.
 */
export function ProgressCardValue({
  children,
  className,
  dataMolId,
}: ProgressCardValueProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="span"
      className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Footer row below the progress bar for metadata or actions.
 * @param props - Footer content and styling.
 * @returns The rendered footer row.
 */
export function ProgressCardFooter({
  children,
  className,
  dataMolId,
}: ProgressCardFooterProps): JSX.Element {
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
