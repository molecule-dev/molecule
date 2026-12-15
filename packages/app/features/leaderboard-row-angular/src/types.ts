/**
 * Types for the Angular leaderboard row.
 *
 * @module
 */

/**
 * Props accepted by the {@link LeaderboardRow} component — the same props
 * `@molecule/app-leaderboard-row-react` accepts. Node-valued props render as
 * text or as projected `[slot=<name>]` content.
 */
export interface LeaderboardRowProps {
  /** Content to compose directly inside the row. */
  children?: unknown
  /** 1-based rank. */
  rank?: number
  /** Display name: text, or `[slot=name]` content. */
  name?: unknown
  /** Optional avatar URL. */
  avatarSrc?: string
  /** Score / metric: text, or `[slot=score]` content. */
  score?: unknown
  /** Optional change indicator (positive = climbed). */
  rankDelta?: number
  /** Optional secondary line (team, level, country): text, or `[slot=subtitle]` content. */
  subtitle?: unknown
  /** Whether this row represents the current user (highlighted). */
  isMe?: boolean
  /** Click handler (a native click on the row, with the DOM event; also runs, with no event, on Enter / Space). */
  onClick?: (event?: MouseEvent) => void
  /** Extra classes. */
  className?: string
}

/** Props for {@link LeaderboardRowRank}. */
export interface LeaderboardRowRankProps {
  /** Region content. */
  children?: unknown
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link LeaderboardRowBody}. */
export interface LeaderboardRowBodyProps {
  /** Region content. */
  children?: unknown
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link LeaderboardRowName}. */
export interface LeaderboardRowNameProps {
  /** Region content. */
  children?: unknown
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link LeaderboardRowSubtitle}. */
export interface LeaderboardRowSubtitleProps {
  /** Region content. */
  children?: unknown
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link LeaderboardRowScore}. */
export interface LeaderboardRowScoreProps {
  /** Region content. */
  children?: unknown
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}
