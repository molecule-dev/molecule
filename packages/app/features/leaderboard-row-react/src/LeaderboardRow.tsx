import type { ReactElement, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import type { KitKeyboardEvent } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Avatar } from '@molecule/app-ui-react'
import { Box, Pressable, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link LeaderboardRow}. */
export interface LeaderboardRowProps {
  /** Content to compose directly inside the row. */
  children?: ReactNode
  /** 1-based rank. */
  rank?: number
  /** Display name. */
  name?: ReactNode
  /** Optional avatar URL. */
  avatarSrc?: string
  /** Score / metric. */
  score?: ReactNode
  /** Optional change indicator (positive = climbed). */
  rankDelta?: number
  /** Optional secondary line (team, level, country). */
  subtitle?: ReactNode
  /** Whether this row represents the current user (highlighted). */
  isMe?: boolean
  /** Click handler. Also runs, with no event, on Enter / Space while set. */
  onClick?: () => void
  /** Extra classes. */
  className?: string
}

/** Props for {@link LeaderboardRowRank}. */
export interface LeaderboardRowRankProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link LeaderboardRowBody}. */
export interface LeaderboardRowBodyProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link LeaderboardRowName}. */
export interface LeaderboardRowNameProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link LeaderboardRowSubtitle}. */
export interface LeaderboardRowSubtitleProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link LeaderboardRowScore}. */
export interface LeaderboardRowScoreProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/**
 * The rank cell region of a leaderboard row.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function LeaderboardRowRank({
  children,
  className,
  dataMolId,
}: LeaderboardRowRankProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="span"
      className={cm.cn(cm.shrink0, cm.fontWeight('bold'), cm.textCenter, className)}
      data-mol-id={dataMolId}
      webStyle={{ minWidth: 32 }}
    >
      {children}
    </Box>
  )
}

/**
 * The flexible body column for a leaderboard player's name and subtitle.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function LeaderboardRowBody({
  children,
  className,
  dataMolId,
}: LeaderboardRowBodyProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex1, cm.stack(0 as const), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * The display name region of a leaderboard row.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function LeaderboardRowName({
  children,
  className,
  dataMolId,
}: LeaderboardRowNameProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="span"
      className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * The secondary subtitle region of a leaderboard row.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function LeaderboardRowSubtitle({
  children,
  className,
  dataMolId,
}: LeaderboardRowSubtitleProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box as="span" className={cm.cn(cm.textSize('xs'), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * The score region of a leaderboard row.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function LeaderboardRowScore({
  children,
  className,
  dataMolId,
}: LeaderboardRowScoreProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="span"
      className={cm.cn(cm.textSize('sm'), cm.fontWeight('bold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

const MEDAL: Record<number, string> = { 1: '🥇', 2: '🥈', 3: '🥉' }

/**
 * Leaderboard row — rank + avatar + name + score + optional rank-delta
 * arrow. Top 3 ranks render a medal in place of the numeric rank. With
 * `onClick` the row is a button in the a11y tree (Enter / Space activate it).
 * @param props - Component props (see {@link LeaderboardRowProps}).
 */
export function LeaderboardRow({
  children,
  rank,
  name,
  avatarSrc,
  score,
  rankDelta,
  subtitle: subtitleProp,
  isMe,
  onClick,
  className,
}: LeaderboardRowProps): ReactElement {
  const subtitle = slot(subtitleProp)
  const hasChildren = slot(children) != null
  const hasName = slot(name) != null
  const hasScore = slot(score) != null
  const showRank = rank !== undefined
  const showAvatar = !hasChildren || hasName || avatarSrc !== undefined
  const showNameColumn = !hasChildren || hasName || subtitle != null
  const showScore = !hasChildren || hasScore
  const cm = getClassMap()
  const dispName = typeof name === 'string' ? name : 'Player'
  // When the row is interactive, promote the <div> to a real button in the
  // a11y tree: role/tabIndex make it focusable and Enter/Space activate it,
  // matching native button keyboard semantics.
  const handleKeyDown = onClick
    ? (event: KitKeyboardEvent): void => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onClick()
        }
      }
    : undefined
  return (
    <Pressable
      as="div"
      onClick={onClick}
      onKeyDown={handleKeyDown}
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      className={cm.cn(
        cm.flex({ align: 'center', gap: 'sm' }),
        cm.sp('px', 3),
        cm.sp('py', 2),
        onClick ? cm.cursorPointer : undefined,
        isMe ? cm.bgTone('info', { subtle: true }) : undefined,
        className,
      )}
      webStyle={isMe ? { borderRadius: 8 } : undefined}
    >
      {showRank && (
        <Text
          as="span"
          className={cm.cn(cm.shrink0, cm.fontWeight('bold'), cm.textCenter)}
          webStyle={{ minWidth: 32 }}
        >
          {MEDAL[rank] ?? `#${rank}`}
        </Text>
      )}
      {showAvatar && <Avatar src={avatarSrc} alt={dispName} name={dispName} size="sm" />}
      {showNameColumn && (
        <Box as="div" className={cm.cn(cm.flex1, cm.stack(0 as const))}>
          <Box as="span" className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}>
            {name}
          </Box>
          {subtitle && (
            <Box as="span" className={cm.textSize('xs')}>
              {subtitle}
            </Box>
          )}
        </Box>
      )}
      {rankDelta !== undefined && rankDelta !== 0 && (
        <Text
          as="span"
          className={cm.cn(
            cm.textSize('xs'),
            cm.fontWeight('semibold'),
            cm.textTone(rankDelta > 0 ? 'success' : 'error'),
          )}
        >
          {rankDelta > 0 ? '▲' : '▼'} {Math.abs(rankDelta)}
        </Text>
      )}
      {showScore && (
        <Box as="span" className={cm.cn(cm.textSize('sm'), cm.fontWeight('bold'))}>
          {score}
        </Box>
      )}
      {children}
    </Pressable>
  )
}
