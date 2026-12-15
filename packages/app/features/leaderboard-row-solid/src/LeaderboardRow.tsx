/**
 * Solid leaderboard row: rank + avatar + name + score + optional rank-delta
 * arrow.
 *
 * Solid counterpart of `@molecule/app-leaderboard-row-react`'s
 * `LeaderboardRow` — the same props (React names), the same DOM for the same
 * input.
 *
 * @module
 */

import type { Component } from 'solid-js'

import { PresentWhileNode, rendersNode, resolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Avatar } from '@molecule/app-ui-solid'

import type {
  LeaderboardRowBodyProps,
  LeaderboardRowNameProps,
  LeaderboardRowProps,
  LeaderboardRowRankProps,
  LeaderboardRowScoreProps,
  LeaderboardRowSubtitleProps,
} from './types.js'

/** The medal emoji rendered in place of the rank for the top three. */
const MEDAL: Record<number, string> = { 1: '🥇', 2: '🥈', 3: '🥉' }

/** The rank cell region of a leaderboard row. */
export const LeaderboardRowRank: Component<LeaderboardRowRankProps> = (props) => {
  const cm = getClassMap()
  return (
    <span
      class={cm.cn(cm.shrink0, cm.fontWeight('bold'), cm.textCenter, props.className)}
      data-mol-id={props.dataMolId}
      style={{ 'min-width': '32px' }}
    >
      {props.children}
    </span>
  )
}

/** The flexible body column for a leaderboard player's name and subtitle. */
export const LeaderboardRowBody: Component<LeaderboardRowBodyProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.flex1, cm.stack(0 as const), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/** The display name region of a leaderboard row. */
export const LeaderboardRowName: Component<LeaderboardRowNameProps> = (props) => {
  const cm = getClassMap()
  return (
    <span
      class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </span>
  )
}

/** The secondary subtitle region of a leaderboard row. */
export const LeaderboardRowSubtitle: Component<LeaderboardRowSubtitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <span class={cm.cn(cm.textSize('xs'), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </span>
  )
}

/** The score region of a leaderboard row. */
export const LeaderboardRowScore: Component<LeaderboardRowScoreProps> = (props) => {
  const cm = getClassMap()
  return (
    <span
      class={cm.cn(cm.textSize('sm'), cm.fontWeight('bold'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </span>
  )
}

/**
 * Leaderboard row — rank + avatar + name + score + optional rank-delta
 * arrow. Top 3 ranks render a medal in place of the numeric rank. Ranks 1–3
 * render medal emoji instead of the rank number; there is no prop to disable
 * them. When `name` is not a plain string the Avatar's accessible name falls
 * back to 'Player'. With `onClick` the row is a button in the a11y tree
 * (Enter / Space activate it).
 *
 * @param props - Component props (see {@link LeaderboardRowProps}).
 * @returns The rendered leaderboard row.
 */
export const LeaderboardRow: Component<LeaderboardRowProps> = (props) => {
  const cm = getClassMap()
  const content = resolveNode(() => props.children)
  const nameNode = resolveNode(() => props.name)
  const subtitleNode = resolveNode(() => props.subtitle)
  const scoreNode = resolveNode(() => props.score)
  const clickable = (): boolean => typeof props.onClick === 'function'
  const hasChildren = (): boolean => rendersNode(content())
  const hasName = (): boolean => rendersNode(nameNode())
  const hasSubtitle = (): boolean => rendersNode(subtitleNode())
  const hasScore = (): boolean => rendersNode(scoreNode())
  const showRank = (): boolean => props.rank !== undefined
  const showAvatar = (): boolean => !hasChildren() || hasName() || props.avatarSrc !== undefined
  const showNameColumn = (): boolean => !hasChildren() || hasName() || hasSubtitle()
  const showScore = (): boolean => !hasChildren() || hasScore()
  const displayName = (): string => {
    const n = nameNode()
    return typeof n === 'string' ? n : 'Player'
  }
  // When the row is interactive, Enter / Space activate it (React's
  // `handleKeyDown`): preventDefault, then the click handler with no event.
  const handleKeyDown = (event: KeyboardEvent): void => {
    const onClick = props.onClick
    if (!onClick) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onClick()
    }
  }

  return (
    <div
      class={cm.cn(
        cm.flex({ align: 'center', gap: 'sm' }),
        cm.sp('px', 3),
        cm.sp('py', 2),
        clickable() ? cm.cursorPointer : undefined,
        props.isMe ? cm.bgTone('info', { subtle: true }) : undefined,
        props.className,
      )}
      style={props.isMe ? { 'border-radius': '8px' } : undefined}
      role={clickable() ? 'button' : undefined}
      tabindex={clickable() ? 0 : undefined}
      onClick={props.onClick}
      onKeyDown={handleKeyDown}
    >
      {showRank() && (
        <span
          class={cm.cn(cm.shrink0, cm.fontWeight('bold'), cm.textCenter)}
          style={{ 'min-width': '32px' }}
        >
          {MEDAL[props.rank as number] ?? `#${props.rank}`}
        </span>
      )}
      {showAvatar() && (
        <Avatar src={props.avatarSrc} alt={displayName()} name={displayName()} size="sm" />
      )}
      {showNameColumn() && (
        <div class={cm.cn(cm.flex1, cm.stack(0 as const))}>
          <span class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}>{nameNode()}</span>
          {/* React's `slot(subtitle) && …`: an empty list renders nothing. */}
          <PresentWhileNode node={subtitleNode()}>
            {(subtitle) => <span class={cm.textSize('xs')}>{subtitle()}</span>}
          </PresentWhileNode>
        </div>
      )}
      {/* React's `rankDelta !== undefined && rankDelta !== 0`: a zero delta renders nothing. */}
      {props.rankDelta !== undefined && props.rankDelta !== 0 && (
        <span
          class={cm.cn(
            cm.textSize('xs'),
            cm.fontWeight('semibold'),
            cm.textTone(props.rankDelta > 0 ? 'success' : 'error'),
          )}
        >
          {props.rankDelta > 0 ? '▲' : '▼'} {Math.abs(props.rankDelta)}
        </span>
      )}
      {showScore() && (
        <span class={cm.cn(cm.textSize('sm'), cm.fontWeight('bold'))}>{scoreNode()}</span>
      )}
      {content()}
    </div>
  )
}
