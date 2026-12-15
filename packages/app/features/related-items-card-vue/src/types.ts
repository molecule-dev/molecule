/**
 * Types for the Vue card container for cross-linked / related item lists.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

/** Props accepted by the {@link RelatedItemsCard} component. */
export interface RelatedItemsCardProps<T = unknown> {
  /**
   * Card heading. A string renders as text; a node is passed as the prop or
   * as the same-named slot — both work (optional when composing with `children`).
   */
  title?: VNodeChild
  /**
   * Optional leading icon in the header. A node is passed as the prop or as
   * the same-named `icon` slot — both work.
   */
  icon?: VNodeChild
  /** Items to render (optional when composing with `children`). */
  items?: readonly T[]
  /** Render function for each item (optional when composing with `children`). */
  renderItem?: (item: T, index: number) => VNodeChild
  /** Called when an item row is clicked (if applicable). */
  onItemClick?: (item: T, index: number) => void
  /**
   * Rendered when `items` is empty. A node is passed as the prop or as the
   * same-named `emptyState` slot — both work.
   */
  emptyState?: VNodeChild
  /** Optional "View all" link rendered in the header. */
  viewAllHref?: string
  /**
   * Optional right-aligned header actions (e.g. "Add new" button). A node is
   * passed as the prop or as the same-named `headerActions` slot — both work.
   */
  headerActions?: VNodeChild
  /** Extra classes on the Card. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
  /** Custom card composition or additional content rendered below the list/empty state (the default slot). */
  children?: VNodeChild
}

/** Props accepted by {@link RelatedItemsCardHeader}. */
export interface RelatedItemsCardHeaderProps {
  /** Content of the header row (the default slot). */
  children?: VNodeChild
  /** Extra classes on the header row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardHeading}. */
export interface RelatedItemsCardHeadingProps {
  /** Content of the heading group (the default slot). */
  children?: VNodeChild
  /** Extra classes on the heading group. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardTitle}. */
export interface RelatedItemsCardTitleProps {
  /** Content of the card title heading (the default slot). */
  children?: VNodeChild
  /** Extra classes on the title heading. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardActions}. */
export interface RelatedItemsCardActionsProps {
  /** Content of the header actions group (the default slot). */
  children?: VNodeChild
  /** Extra classes on the header actions group. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardList}. */
export interface RelatedItemsCardListProps {
  /** List items inside the card list (the default slot). */
  children?: VNodeChild
  /** Extra classes on the list element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardItem}. */
export interface RelatedItemsCardItemProps {
  /** Content of a single related item row (the default slot). */
  children?: VNodeChild
  /** Extra classes on the list item element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardEmpty}. */
export interface RelatedItemsCardEmptyProps {
  /** Content of the empty state region (the default slot). */
  children?: VNodeChild
  /** Extra classes on the empty state region. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
