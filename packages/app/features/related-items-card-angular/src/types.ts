/**
 * Types of `@molecule/app-related-items-card-angular` — the Angular
 * counterpart of `@molecule/app-related-items-card-react`, same props and DOM.
 *
 * @module
 */

/**
 * Props accepted by {@link RelatedItemsCard} — the same props
 * `@molecule/app-related-items-card-react` accepts. Node-valued props
 * (`title`, `icon`, `emptyState`, `headerActions`) are projected content in
 * Angular (an input cannot carry a node): pass a string value through the
 * input, and element content in the host template as `[slot=<name>]` content.
 */
export interface RelatedItemsCardProps<T = unknown> {
  /**
   * Card heading. A string or number renders as text; element content is
   * projected as `[slot=title]` content instead (optional when composing with `children`).
   */
  title?: unknown
  /** Optional leading icon, projected as `[slot=icon]` content. */
  icon?: unknown
  /** Items to render (optional when composing with `children`). */
  items?: readonly T[]
  /**
   * Render function for each item. Angular passes a `TemplateRef` whose
   * context carries the item as `$implicit` (and `a0`, the way the conformance
   * kit maps a React render function) and the index as `a1`.
   */
  renderItem?: unknown
  /** Called when an item row is clicked (if applicable). */
  onItemClick?: (item: T, index: number) => void
  /**
   * Rendered when `items` is empty. A string or number renders as text;
   * element content is projected as `[slot=emptyState]` content instead.
   */
  emptyState?: unknown
  /** Optional "View all" link rendered in the header. */
  viewAllHref?: string
  /** Optional right-aligned header actions, projected as `[slot=headerActions]` content. */
  headerActions?: unknown
  /** Extra classes on the Card. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
  /** Custom card composition or additional content rendered below the list/empty state, projected as default content. */
  children?: unknown
}

/** Props accepted by {@link RelatedItemsCardHeader}. */
export interface RelatedItemsCardHeaderProps {
  /** Projected content of the header row. */
  children?: unknown
  /** Extra classes on the header row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardHeading}. */
export interface RelatedItemsCardHeadingProps {
  /** Projected content of the heading group. */
  children?: unknown
  /** Extra classes on the heading group. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardTitle}. */
export interface RelatedItemsCardTitleProps {
  /** Projected content of the card title heading. */
  children?: unknown
  /** Extra classes on the title heading. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardActions}. */
export interface RelatedItemsCardActionsProps {
  /** Projected content of the header actions group. */
  children?: unknown
  /** Extra classes on the header actions group. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardList}. */
export interface RelatedItemsCardListProps {
  /** Projected list items inside the card list. */
  children?: unknown
  /** Extra classes on the list element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardItem}. */
export interface RelatedItemsCardItemProps {
  /** Projected content of a single related item row. */
  children?: unknown
  /** Extra classes on the list item element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link RelatedItemsCardEmpty}. */
export interface RelatedItemsCardEmptyProps {
  /** Projected content of the empty state region. */
  children?: unknown
  /** Extra classes on the empty state region. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
