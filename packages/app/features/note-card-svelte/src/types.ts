/**
 * Types for the Svelte sticky-note style card.
 *
 * @module
 */

import type { Snippet } from 'svelte'

/** Props for {@link NoteCard}. */
export interface NoteCardProps {
  /**
   * Note title. A string renders as text; a node arrives as a same-named
   * snippet.
   */
  title?: Snippet | string
  /** Note body text; a node arrives as a snippet (optional when composing with `children`). */
  body?: Snippet | string
  /**
   * Background tint (CSS colour). The documented note tints (yellow
   * `#fef9c3`, green `#dcfce7`, blue `#dbeafe`, red `#fee2e2`, amber
   * `#fef3c7`) render as the theme's light tint of their tone; a colour
   * with no tone is data, applied as given.
   */
  color?: string
  /** Optional pin / starred indicator. */
  pinned?: boolean
  /**
   * Optional last-modified display. A string renders as text; a node arrives
   * as a snippet.
   */
  modifiedAt?: Snippet | string
  /** Optional right-side actions (edit, archive, delete); arrives as a snippet. */
  actions?: Snippet
  /**
   * Activates the card: while it is set, an empty, transparent native button
   * covers the whole card and calls this on click — Enter and Space included,
   * natively, since the control is a real button. The button is named by the
   * title when there is one, else the body. The card's other controls (the
   * `actions` slot) sit above that button and keep their own clicks, so they
   * do not fire this.
   */
  onClick?: () => void
  /** Composable children (e.g. `<NoteCardTitle>`, `<NoteCardBody>`, `<NoteCardFooter>`). */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
}

/** Props for {@link NoteCardTitle}. */
export interface NoteCardTitleProps {
  /** Heading content. */
  children?: Snippet | string
  /** Extra classes on the heading. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props for {@link NoteCardBody}. */
export interface NoteCardBodyProps {
  /** Body content. */
  children?: Snippet | string
  /** Extra classes on the body container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props for {@link NoteCardFooter}. */
export interface NoteCardFooterProps {
  /** Footer contents (e.g. `<NoteCardMeta>` and `<NoteCardActions>`). */
  children?: Snippet | string
  /** Extra classes on the footer. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props for {@link NoteCardMeta}. */
export interface NoteCardMetaProps {
  /** Metadata text (e.g. last-modified timestamp). */
  children?: Snippet | string
  /** Extra classes on the metadata span. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props for {@link NoteCardActions}. */
export interface NoteCardActionsProps {
  /** Action controls (buttons, menus). */
  children?: Snippet | string
  /** Extra classes on the actions wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}
