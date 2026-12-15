/**
 * Types for the Svelte leaderboard list container.
 *
 * @module
 */

import type { Snippet } from 'svelte'

/**
 * Props accepted by the {@link LeaderboardList} component — the same props
 * `@molecule/app-leaderboard-list-react` accepts, with node props as snippets.
 */
export interface LeaderboardListProps<T = unknown> {
  /** One entry per row for the optional row renderer. Pass an empty array to show `emptyState`. */
  items?: T[]
  /** Composed content, or a row renderer when `items` is supplied. */
  children?: Snippet | Snippet<[item: T, index: number]>
  /** Optional title above the list. */
  title?: Snippet
  /** Optional period selector / actions row. */
  actions?: Snippet
  /** Optional empty state. Rendered when there are no rows or composed content. */
  emptyState?: Snippet
  /** Extra classes. */
  className?: string
}

interface RegionProps {
  /** Content of the region. */
  children?: Snippet
  /** Extra classes on the region. */
  className?: string
  /** Stable element identifier. */
  dataMolId?: string
}

/** Props for {@link LeaderboardListHeader}. */
export interface LeaderboardListHeaderProps extends RegionProps {}

/** Props for {@link LeaderboardListTitle}. */
export interface LeaderboardListTitleProps extends RegionProps {}

/** Props for {@link LeaderboardListActions}. */
export interface LeaderboardListActionsProps extends RegionProps {}

/** Props for {@link LeaderboardListBody}. */
export interface LeaderboardListBodyProps extends RegionProps {}

/** Props for {@link LeaderboardListEmptyState}. */
export interface LeaderboardListEmptyStateProps extends RegionProps {}
