/**
 * Composable sub-components for {@link NoteCard}: title, body, footer, meta,
 * and actions.
 *
 * @module
 */

import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link NoteCardTitle}. */
export interface NoteCardTitleProps {
  /** Heading content. */
  children?: ReactNode
  /** Extra classes on the heading. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/**
 * Title heading for composing a {@link NoteCard}.
 *
 * @param props - Component props (see {@link NoteCardTitleProps}).
 * @returns The rendered title heading.
 */
export function NoteCardTitle({ children, className, dataMolId }: NoteCardTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h3"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('sm'), cm.fontWeight('bold'), className)}
    >
      {children}
    </Text>
  )
}

/** Props for {@link NoteCardBody}. */
export interface NoteCardBodyProps {
  /** Body content. */
  children?: ReactNode
  /** Extra classes on the body container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/**
 * Pre-wrapped body region for composing a {@link NoteCard}.
 *
 * @param props - Component props (see {@link NoteCardBodyProps}).
 * @returns The rendered body container.
 */
export function NoteCardBody({ children, className, dataMolId }: NoteCardBodyProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('sm'), className)}
      webStyle={{ whiteSpace: 'pre-wrap' }}
    >
      {children}
    </Box>
  )
}

/** Props for {@link NoteCardFooter}. */
export interface NoteCardFooterProps {
  /** Footer contents (e.g. `<NoteCardMeta>` and `<NoteCardActions>`). */
  children?: ReactNode
  /** Extra classes on the footer. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/**
 * Footer row for composing a {@link NoteCard}.
 *
 * @param props - Component props (see {@link NoteCardFooterProps}).
 * @returns The rendered footer row.
 */
export function NoteCardFooter({
  children,
  className,
  dataMolId,
}: NoteCardFooterProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="footer"
      data-mol-id={dataMolId}
      className={cm.cn(cm.flex({ align: 'center', justify: 'between', gap: 'sm' }), className)}
    >
      {children}
    </Box>
  )
}

/** Props for {@link NoteCardMeta}. */
export interface NoteCardMetaProps {
  /** Metadata text (e.g. last-modified timestamp). */
  children?: ReactNode
  /** Extra classes on the metadata span. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/**
 * Compact metadata label for composing a {@link NoteCardFooter}.
 *
 * @param props - Component props (see {@link NoteCardMetaProps}).
 * @returns The rendered metadata span.
 */
export function NoteCardMeta({ children, className, dataMolId }: NoteCardMetaProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text as="span" data-mol-id={dataMolId} className={cm.cn(cm.textSize('xs'), className)}>
      {children}
    </Text>
  )
}

/** Props for {@link NoteCardActions}. */
export interface NoteCardActionsProps {
  /** Action controls (buttons, menus). */
  children?: ReactNode
  /** Extra classes on the actions wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/**
 * Interactive actions container positioned above a clickable {@link NoteCard}'s
 * overlay button.
 *
 * @param props - Component props (see {@link NoteCardActionsProps}).
 * @returns The rendered actions wrapper.
 */
export function NoteCardActions({
  children,
  className,
  dataMolId,
}: NoteCardActionsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" data-mol-id={dataMolId} className={cm.cn(cm.position('relative'), className)}>
      {children}
    </Box>
  )
}
