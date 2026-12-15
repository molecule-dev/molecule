/**
 * Types for the Solid card container for cross-linked / related item lists.
 *
 * @module
 */

import type { JSX } from 'solid-js'

/** Props accepted by the {@link RelatedItemsCard} component. */
export interface RelatedItemsCardProps<T = unknown> {
  /** Card heading (optional when composing with `children`). */
  title?: JSX.Element
  /** Optional leading icon in the header. */
  icon?: JSX.Element
  /** Items to render (optional when composing with `children`). */
  items?: readonly T[]
  /** Render function for each item (optional when composing with `children`). */
  renderItem?: (item: T, index: number) => JSX.Element
  /** Called when an item row is clicked (if applicable). */
  onItemClick?: (item: T, index: number) => void
  /** Rendered when `items` is empty. */
  emptyState?: JSX.Element
  /** Optional "View all" link rendered in the header. */
  viewAllHref?: string
  /** Optional right-aligned header actions (e.g. "Add new" button). */
  headerActions?: JSX.Element
  /** Extra classes on the Card. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
  /** Custom card composition or additional content rendered below the list/empty state. */
  children?: JSX.Element
}

/** Props accepted by {@link RelatedItemsCardHeader}. */
export interface RelatedItemsCardHeaderProps {
  /** Content of the header row. */
  children?: JSX.Element
  /** Extra classes on the header row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardHeading}. */
export interface RelatedItemsCardHeadingProps {
  /** Content of the heading group. */
  children?: JSX.Element
  /** Extra classes on the heading group. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardTitle}. */
export interface RelatedItemsCardTitleProps {
  /** Content of the card title heading. */
  children?: JSX.Element
  /** Extra classes on the title heading. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardActions}. */
export interface RelatedItemsCardActionsProps {
  /** Content of the header actions group. */
  children?: JSX.Element
  /** Extra classes on the header actions group. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardList}. */
export interface RelatedItemsCardListProps {
  /** List items inside the card list. */
  children?: JSX.Element
  /** Extra classes on the list element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardItem}. */
export interface RelatedItemsCardItemProps {
  /** Content of a single related item row. */
  children?: JSX.Element
  /** Extra classes on the list item element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardEmpty}. */
export interface RelatedItemsCardEmptyProps {
  /** Content of the empty state region. */
  children?: JSX.Element
  /** Extra classes on the empty state region. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
