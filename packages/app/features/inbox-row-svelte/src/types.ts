/**
 * Types for the Svelte inbox / message-list row.
 *
 * @module
 */

import type { Snippet } from 'svelte'

/**
 * A node-valued prop: a Svelte snippet (what React renders as an element), or
 * the plain string / number React renders as text.
 */
type InboxRowNode = Snippet | string | number

/** Props accepted by the {@link InboxRow} component. */
export interface InboxRowProps {
  /** Content to compose directly inside the row. */
  children?: InboxRowNode
  /** Sender display. A plain string also names the avatar's image. */
  sender?: InboxRowNode
  /** Avatar URL fallback for sender. */
  senderAvatarSrc?: string
  /** Subject / headline. */
  subject?: InboxRowNode
  /** Preview / first line of body. */
  preview?: InboxRowNode
  /** Display timestamp. */
  timestamp?: InboxRowNode
  /** Whether the message is unread (drives bold + dot). */
  unread?: boolean
  /** Whether the message is starred / flagged. */
  starred?: boolean
  /** Optional attachment indicator. */
  hasAttachment?: boolean
  /** Optional labels / tags chip row. */
  labels?: InboxRowNode
  /** Right-side selection slot (checkbox). */
  selectionSlot?: InboxRowNode
  /**
   * Click handler — typically opens the message. While it is set, the whole
   * row is clickable through a transparent native button laid over it, named
   * by the sender and the subject (two ids, `aria-labelledby="<senderId>
   * <subjectId>"`); the inner controls — the star toggle, the selection slot
   * and the labels slot — sit above that button and keep their own clicks.
   */
  onClick?: () => void
  /** Star toggle. */
  onToggleStar?: () => void
  /** Hide the sender avatar when true. */
  hideAvatar?: boolean
  /**
   * Row layout mode: `'two-line'` stacks sender+labels above subject+preview
   * (default); `'single-line'` places them in one horizontal flex row.
   */
  layout?: 'two-line' | 'single-line'
  /** Extra classes. */
  className?: string
}

/** Content and attributes shared by all message regions. */
export interface InboxRowRegionProps extends Pick<InboxRowProps, 'children' | 'className'> {
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link InboxRowBody}. */
export type InboxRowBodyProps = InboxRowRegionProps

/** Props for {@link InboxRowSender}. */
export type InboxRowSenderProps = InboxRowRegionProps

/** Props for {@link InboxRowSubject}. */
export type InboxRowSubjectProps = InboxRowRegionProps

/** Props for {@link InboxRowPreview}. */
export type InboxRowPreviewProps = InboxRowRegionProps

/** Props for {@link InboxRowLabels}. */
export type InboxRowLabelsProps = InboxRowRegionProps

/** Props for {@link InboxRowSelection}. */
export type InboxRowSelectionProps = InboxRowRegionProps

/** Props for {@link InboxRowTimestamp}. */
export type InboxRowTimestampProps = InboxRowRegionProps
