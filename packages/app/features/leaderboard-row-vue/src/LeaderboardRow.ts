/**
 * Vue leaderboard row: rank + avatar + name + score + optional rank-delta
 * arrow.
 *
 * Vue counterpart of `@molecule/app-leaderboard-row-react`'s
 * `LeaderboardRow` — the same props (React names), the same DOM for the same
 * input.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Avatar } from '@molecule/app-ui-vue'
import { toChildArray } from '@molecule/app-vue'

/** The medal emoji rendered in place of the rank for the top three. */
const MEDAL: Record<number, string> = { 1: '🥇', 2: '🥈', 3: '🥉' }

/**
 * Resolves a node-valued prop that may also arrive as a same-named slot: the
 * slot wins, and an absent pair contributes nothing.
 *
 * @param slot - The slot render function, when the caller passed the slot.
 * @param prop - The prop value, when the caller passed the prop.
 * @returns The nodes to render.
 */
const slotOrProp = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | null | undefined,
): VNodeChild[] => {
  if (slot) return toChildArray(slot())
  return prop != null ? toChildArray(prop) : []
}

/** The rank cell region of a leaderboard row. */
export const LeaderboardRowRank = defineComponent({
  name: 'LeaderboardRowRank',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'span',
        {
          class: cm.cn(cm.shrink0, cm.fontWeight('bold'), cm.textCenter, props.className),
          'data-mol-id': props.dataMolId,
          style: { minWidth: '32px' },
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** The flexible body column for a leaderboard player's name and subtitle. */
export const LeaderboardRowBody = defineComponent({
  name: 'LeaderboardRowBody',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        {
          class: cm.cn(cm.flex1, cm.stack(0 as const), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** The display name region of a leaderboard row. */
export const LeaderboardRowName = defineComponent({
  name: 'LeaderboardRowName',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'span',
        {
          class: cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** The secondary subtitle region of a leaderboard row. */
export const LeaderboardRowSubtitle = defineComponent({
  name: 'LeaderboardRowSubtitle',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'span',
        {
          class: cm.cn(cm.textSize('xs'), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** The score region of a leaderboard row. */
export const LeaderboardRowScore = defineComponent({
  name: 'LeaderboardRowScore',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'span',
        {
          class: cm.cn(cm.textSize('sm'), cm.fontWeight('bold'), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/**
 * Leaderboard row — rank + avatar + name + score + optional rank-delta
 * arrow. Top 3 ranks render a medal in place of the numeric rank. Ranks 1–3
 * render medal emoji instead of the rank number; there is no prop to disable
 * them. When `name` is not a plain string the Avatar's accessible name falls
 * back to 'Player'. With `onClick` the row is a button in the a11y tree
 * (Enter / Space activate it). Node-valued props (`name`, `score`,
 * `subtitle`) arrive as a prop AND a same-named slot; the component accepts
 * either.
 *
 * @param props - Component props (see {@link LeaderboardRowProps}).
 * @returns The leaderboard row component.
 */
export const LeaderboardRow = defineComponent({
  name: 'LeaderboardRow',
  props: {
    children: null,
    rank: { type: Number, default: undefined },
    name: null,
    avatarSrc: { type: String, default: undefined },
    score: null,
    rankDelta: { type: Number, default: undefined },
    subtitle: null,
    isMe: { type: Boolean, default: undefined },
    onClick: { type: Function as PropType<() => void>, default: undefined },
    className: { type: String, default: undefined },
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    // When the row is interactive, Enter / Space activate it (React's
    // `handleKeyDown`): preventDefault, then the click handler with no event.
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (!props.onClick) return
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        props.onClick()
      }
    }

    return (): VNode => {
      const defaultChildren = toChildArray(slots.default ? slots.default() : props.children)
      const hasChildren = defaultChildren.length > 0
      const nameNodes = slotOrProp(slots.name, props.name)
      const subtitleNodes = slotOrProp(slots.subtitle, props.subtitle)
      const scoreNodes = slotOrProp(slots.score, props.score)
      const showRank = props.rank !== undefined
      const showAvatar = !hasChildren || nameNodes.length > 0 || props.avatarSrc !== undefined
      const showNameColumn = !hasChildren || nameNodes.length > 0 || subtitleNodes.length > 0
      const showScore = !hasChildren || scoreNodes.length > 0
      const displayName = typeof props.name === 'string' ? props.name : 'Player'
      return h(
        'div',
        {
          class: cm.cn(
            cm.flex({ align: 'center', gap: 'sm' }),
            cm.sp('px', 3),
            cm.sp('py', 2),
            props.onClick ? cm.cursorPointer : undefined,
            props.isMe ? cm.bgTone('info', { subtle: true }) : undefined,
            props.className,
          ),
          style: props.isMe ? { borderRadius: '8px' } : undefined,
          onClick: props.onClick,
          onKeydown: handleKeyDown,
          role: props.onClick ? 'button' : undefined,
          tabindex: props.onClick ? 0 : undefined,
        },
        [
          ...(showRank
            ? [
                h(
                  'span',
                  {
                    class: cm.cn(cm.shrink0, cm.fontWeight('bold'), cm.textCenter),
                    // React's `{ minWidth: 32 }` renders `min-width: 32px`.
                    style: { minWidth: '32px' },
                  },
                  MEDAL[props.rank as number] ?? `#${props.rank}`,
                ),
              ]
            : []),
          ...(showAvatar
            ? [h(Avatar, { src: props.avatarSrc, alt: displayName, name: displayName, size: 'sm' })]
            : []),
          ...(showNameColumn
            ? [
                h('div', { class: cm.cn(cm.flex1, cm.stack(0 as const)) }, [
                  h(
                    'span',
                    { class: cm.cn(cm.textSize('sm'), cm.fontWeight('semibold')) },
                    nameNodes,
                  ),
                  // React's `{subtitle && …}`: a falsy subtitle renders nothing.
                  ...(subtitleNodes.length > 0
                    ? [h('span', { class: cm.textSize('xs') }, subtitleNodes)]
                    : []),
                ]),
              ]
            : []),
          // React's `rankDelta !== undefined && rankDelta !== 0`: a zero delta renders nothing.
          ...(props.rankDelta !== undefined && props.rankDelta !== 0
            ? [
                h(
                  'span',
                  {
                    class: cm.cn(
                      cm.textSize('xs'),
                      cm.fontWeight('semibold'),
                      cm.textTone(props.rankDelta > 0 ? 'success' : 'error'),
                    ),
                  },
                  [props.rankDelta > 0 ? '▲' : '▼', ' ', String(Math.abs(props.rankDelta))],
                ),
              ]
            : []),
          ...(showScore
            ? [h('span', { class: cm.cn(cm.textSize('sm'), cm.fontWeight('bold')) }, scoreNodes)]
            : []),
          ...defaultChildren,
        ],
      )
    }
  },
})
