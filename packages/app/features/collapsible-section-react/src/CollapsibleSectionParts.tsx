/**
 * Composable sub-components for {@link CollapsibleSection}: header row,
 * title heading, actions container, and body container.
 *
 * @module
 */

import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link CollapsibleSectionHeader}. */
export interface CollapsibleSectionHeaderProps {
  /** Header row contents. */
  children?: ReactNode
  /** Extra classes on the header row. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Header row container for {@link CollapsibleSection}. */
export function CollapsibleSectionHeader({
  children,
  className,
  dataMolId,
}: CollapsibleSectionHeaderProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(
        cm.flex({ align: 'center', justify: 'between', gap: 'sm' }),
        cm.w('full'),
        cm.textSize('sm'),
        cm.fontWeight('semibold'),
        className,
      )}
    >
      {children}
    </Box>
  )
}

/** Props for {@link CollapsibleSectionTitle}. */
export interface CollapsibleSectionTitleProps {
  /** Section title text or nodes. */
  children?: ReactNode
  /** Extra classes on the title heading. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Section title heading for {@link CollapsibleSection}. */
export function CollapsibleSectionTitle({
  children,
  className,
  dataMolId,
}: CollapsibleSectionTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h3"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), className)}
    >
      {children}
    </Text>
  )
}

/** Props for {@link CollapsibleSectionActions}. */
export interface CollapsibleSectionActionsProps {
  /** Action controls rendered beside the section title. */
  children?: ReactNode
  /** Extra classes on the actions container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Right-side actions container for {@link CollapsibleSection}. */
export function CollapsibleSectionActions({
  children,
  className,
  dataMolId,
}: CollapsibleSectionActionsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" data-mol-id={dataMolId} className={cm.cn(cm.shrink0, className)}>
      {children}
    </Box>
  )
}

/** Props for {@link CollapsibleSectionBody}. */
export interface CollapsibleSectionBodyProps {
  /** Collapsible section body contents. */
  children?: ReactNode
  /** Extra classes on the body container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Body container for {@link CollapsibleSection}. */
export function CollapsibleSectionBody({
  children,
  className,
  dataMolId,
}: CollapsibleSectionBodyProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" data-mol-id={dataMolId} className={cm.cn(className) || undefined}>
      {children}
    </Box>
  )
}
