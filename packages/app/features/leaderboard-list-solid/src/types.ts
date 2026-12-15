/**
 * Types for the Solid leaderboard list container.
 *
 * @module
 */

import type { JSX } from 'solid-js'

/**
 * Props accepted by the {@link LeaderboardList} component — the same props
 * `@molecule/app-leaderboard-list-react` accepts.
 */
export interface LeaderboardListProps {
  /** Pre-rendered rows or an arrangement of leaderboard list regions. */
  children?: JSX.Element
  /** Optional title above the list. */
  title?: JSX.Element
  /** Optional period selector / actions row. */
  actions?: JSX.Element
  /** Optional empty state. Rendered only when there are no children. */
  emptyState?: JSX.Element
  /** Extra classes. */
  className?: string
}

interface RegionProps {
  /** Content of the region. */
  children?: JSX.Element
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
