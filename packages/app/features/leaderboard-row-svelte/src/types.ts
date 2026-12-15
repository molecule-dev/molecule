/**
 * Types for the Svelte leaderboard row.
 *
 * @module
 */

import type { Snippet } from 'svelte'

/**
 * Props accepted by the {@link LeaderboardRow} component — the same props
 * `@molecule/app-leaderboard-row-react` accepts. Node props are snippets.
 */
export interface LeaderboardRowProps {
  /** Content to compose directly inside the row. */
  children?: Snippet | string | number
  /** 1-based rank. */
  rank?: number
  /** Display name (a string or a snippet). */
  name?: Snippet | string
  /** Optional avatar URL. */
  avatarSrc?: string
  /** Score / metric (a string, a number, or a snippet). */
  score?: Snippet | string | number
  /** Optional change indicator (positive = climbed). */
  rankDelta?: number
  /** Optional secondary line (team, level, country; a string or a snippet). */
  subtitle?: Snippet | string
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
  children?: Snippet | string | number
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link LeaderboardRowBody}. */
export interface LeaderboardRowBodyProps {
  /** Region content. */
  children?: Snippet | string | number
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link LeaderboardRowName}. */
export interface LeaderboardRowNameProps {
  /** Region content. */
  children?: Snippet | string | number
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link LeaderboardRowSubtitle}. */
export interface LeaderboardRowSubtitleProps {
  /** Region content. */
  children?: Snippet | string | number
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link LeaderboardRowScore}. */
export interface LeaderboardRowScoreProps {
  /** Region content. */
  children?: Snippet | string | number
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}
