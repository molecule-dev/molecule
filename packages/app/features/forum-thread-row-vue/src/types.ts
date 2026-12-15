/**
 * Types for the Vue forum / discussion-board thread row.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

/** Props for {@link ForumThreadRow}. */
export interface ForumThreadRowProps {
  /** Thread title. Optional when composing via `children`. */
  title?: VNodeChild
  /** Optional snippet of the OP body. */
  excerpt?: VNodeChild
  /** Aggregate vote score / upvotes. */
  voteScore?: number
  /** Reply count. */
  replyCount?: number
  /** View count. */
  viewCount?: number
  /** Optional pinned indicator. */
  pinned?: boolean
  /** Optional locked indicator. */
  locked?: boolean
  /** Author display. */
  author?: VNodeChild
  /** Created-at display (relative or absolute). */
  createdAt?: VNodeChild
  /** Tag chips. */
  tags?: VNodeChild
  /** Right-side voting controls slot. */
  voteControls?: VNodeChild
  /**
   * Activates the row: the whole row is clickable through a transparent native
   * button laid over it (Enter and Space activate it natively), named by the
   * title — the `<h3>` itself takes the generated id. The `voteControls` and
   * `tags` slots sit above that button and keep their own clicks.
   */
  onClick?: () => void
  /** Custom composable content rendered inside the thread row. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
}

/** Props for {@link ForumThreadRowVotes}. */
export interface ForumThreadRowVotesProps {
  /** Vote score or voting controls content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ForumThreadRowBody}. */
export interface ForumThreadRowBodyProps {
  /** Primary thread body column content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ForumThreadRowHeader}. */
export interface ForumThreadRowHeaderProps {
  /** Header row content (badges and title). */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ForumThreadRowTitle}. */
export interface ForumThreadRowTitleProps {
  /** Thread title text or elements. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ForumThreadRowExcerpt}. */
export interface ForumThreadRowExcerptProps {
  /** Excerpt content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ForumThreadRowMeta}. */
export interface ForumThreadRowMetaProps {
  /** Metadata items (author, timestamp, counts). */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ForumThreadRowTags}. */
export interface ForumThreadRowTagsProps {
  /** Tag chips content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
