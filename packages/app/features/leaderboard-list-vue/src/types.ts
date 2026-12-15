/**
 * Types for the Vue leaderboard list container.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

/**
 * Props accepted by the {@link LeaderboardList} component — the same props
 * `@molecule/app-leaderboard-list-react` accepts.
 */
export interface LeaderboardListProps {
  /**
   * Pre-rendered rows or an arrangement of leaderboard list regions. The
   * default slot takes precedence.
   */
  children?: VNodeChild
  /** Optional title above the list. Passed as a prop or as the same-named slot — both work. */
  title?: VNodeChild
  /** Optional period selector / actions row. Passed as a prop or as the same-named slot — both work. */
  actions?: VNodeChild
  /** Optional empty state. Rendered only when the default slot is empty. */
  emptyState?: VNodeChild
  /** Extra classes. */
  className?: string
}

interface RegionProps {
  /** Content of the region. The default slot takes precedence. */
  children?: VNodeChild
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
