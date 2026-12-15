/**
 * Types for the Svelte conversation / thread row.
 *
 * @module
 */

import type { Snippet } from 'svelte'

/**
 * A node-valued prop: a Svelte snippet (what React renders as an element), or
 * the plain string / number React renders as text.
 */
type MessagePreviewNode = Snippet | string | number

/** Presence state of the contact shown in the avatar dot. */
export type MessagePreviewPresence = 'online' | 'away' | 'offline'

/** Props accepted by the {@link MessagePreview} component. */
export interface MessagePreviewProps {
  /** Content to compose directly inside the row. */
  children?: MessagePreviewNode
  /** Contact display name; a plain string derives the initials. */
  name?: MessagePreviewNode
  /** Last-message preview line. */
  preview?: MessagePreviewNode
  /** Display timestamp, rendered verbatim. */
  timestamp?: MessagePreviewNode
  /** Unread count — 0 hides the pip. */
  unread?: number
  /** Presence state of the avatar dot; `null`/absent hides the dot. */
  presence?: MessagePreviewPresence | null
  /** Apply the active-selection treatment instead of the hover treatment. */
  active?: boolean
  /** Material-symbols icon name (e.g. mail / chat / phone) shown ahead of the preview. */
  channelIcon?: string
  /** Override the initials computed from `name`. */
  initials?: string
  /** Optional href; when set, the row renders as a router link. */
  to?: string
  /** Click handler — typically opens the conversation. */
  onClick?: () => void
  /** Accessible label for the unread pip (defaults to English "`N` unread"). */
  unreadAriaLabel?: string
  /** Extra classes on the outer wrapper. */
  className?: string
}

/** Props for {@link MessagePreviewAvatar}. */
export interface MessagePreviewAvatarProps {
  /** Region content. */
  children?: MessagePreviewNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MessagePreviewBody}. */
export interface MessagePreviewBodyProps {
  /** Region content. */
  children?: MessagePreviewNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MessagePreviewHeader}. */
export interface MessagePreviewHeaderProps {
  /** Region content. */
  children?: MessagePreviewNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MessagePreviewName}. */
export interface MessagePreviewNameProps {
  /** Region content. */
  children?: MessagePreviewNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MessagePreviewTimestamp}. */
export interface MessagePreviewTimestampProps {
  /** Region content. */
  children?: MessagePreviewNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MessagePreviewText}. */
export interface MessagePreviewTextProps {
  /** Region content. */
  children?: MessagePreviewNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}
