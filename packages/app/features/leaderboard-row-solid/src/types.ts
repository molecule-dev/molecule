/**
 * Types for the Solid leaderboard row.
 *
 * @module
 */

import type { JSX } from 'solid-js'

/** Props accepted by the {@link LeaderboardRow} component. */
export interface LeaderboardRowProps {
  /** Content to compose directly inside the row. */
  children?: JSX.Element
  /** 1-based rank. */
  rank?: number
  /** Display name. */
  name?: JSX.Element
  /** Optional avatar URL. */
  avatarSrc?: string
  /** Score / metric. */
  score?: JSX.Element
  /** Optional change indicator (positive = climbed). */
  rankDelta?: number
  /** Optional secondary line (team, level, country). */
  subtitle?: JSX.Element
  /** Whether this row represents the current user (highlighted). */
  isMe?: boolean
  /** Click handler. */
  onClick?: () => void
  /** Extra classes. */
  className?: string
}

/** Props for {@link LeaderboardRowRank}. */
export interface LeaderboardRowRankProps {
  /** Region content. */
  children?: JSX.Element
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link LeaderboardRowBody}. */
export interface LeaderboardRowBodyProps {
  /** Region content. */
  children?: JSX.Element
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link LeaderboardRowName}. */
export interface LeaderboardRowNameProps {
  /** Region content. */
  children?: JSX.Element
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link LeaderboardRowSubtitle}. */
export interface LeaderboardRowSubtitleProps {
  /** Region content. */
  children?: JSX.Element
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link LeaderboardRowScore}. */
export interface LeaderboardRowScoreProps {
  /** Region content. */
  children?: JSX.Element
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}
