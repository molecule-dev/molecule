/**
 * Types for the Svelte card container for cross-linked / related item lists.
 *
 * @module
 */

import type { Snippet } from 'svelte'

import type { ReactNodeProp } from './node-prop.js'

/** Props accepted by the {@link RelatedItemsCard} component. */
export interface RelatedItemsCardProps<T = unknown> {
  /** Card heading. A string renders as text; a node arrives as the same-named snippet (optional when composing with `children`). */
  title?: ReactNodeProp
  /** Optional leading icon in the header; arrives as the same-named snippet. */
  icon?: ReactNodeProp
  /** Items to render (optional when composing with `children`). */
  items?: readonly T[]
  /** Render function for each item; arrives as a snippet with the item and its index (optional when composing with `children`). */
  renderItem?: Snippet<[T, number]>
  /** Called when an item row is clicked (if applicable). */
  onItemClick?: (item: T, index: number) => void
  /** Rendered when `items` is empty; arrives as the same-named snippet. */
  emptyState?: ReactNodeProp
  /** Optional "View all" link rendered in the header. */
  viewAllHref?: string
  /** Optional right-aligned header actions; arrives as the same-named snippet. */
  headerActions?: ReactNodeProp
  /** Extra classes on the Card. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
  /** Custom card composition or additional content rendered below the list/empty state. */
  children?: Snippet | string
}

/** Props accepted by {@link RelatedItemsCardHeader}. */
export interface RelatedItemsCardHeaderProps {
  /** Content of the header row. */
  children?: Snippet | string
  /** Extra classes on the header row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardHeading}. */
export interface RelatedItemsCardHeadingProps {
  /** Content of the heading group. */
  children?: Snippet | string
  /** Extra classes on the heading group. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardTitle}. */
export interface RelatedItemsCardTitleProps {
  /** Content of the card title heading. */
  children?: Snippet | string
  /** Extra classes on the title heading. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardActions}. */
export interface RelatedItemsCardActionsProps {
  /** Content of the header actions group. */
  children?: Snippet | string
  /** Extra classes on the header actions group. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardList}. */
export interface RelatedItemsCardListProps {
  /** List items inside the card list. */
  children?: Snippet | string
  /** Extra classes on the list element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardItem}. */
export interface RelatedItemsCardItemProps {
  /** Content of a single related item row. */
  children?: Snippet | string
  /** Extra classes on the list item element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardEmpty}. */
export interface RelatedItemsCardEmptyProps {
  /** Content of the empty state region. */
  children?: Snippet | string
  /** Extra classes on the empty state region. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
