/**
 * Vue single activity row: avatar (or icon) + actor / verb / target ·
 * timestamp, plus an optional body.
 *
 * Vue counterpart of `@molecule/app-activity-feed-react`'s `ActivityFeedItem` —
 * the same props (React names), the same DOM for the same input.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Avatar } from '@molecule/app-ui-vue'

import type { ActivityFeedItemData } from './types.js'

/**
 * The component's own children (React's `{children}`): the default slot when the
 * caller passed one, else the `children` prop — and nothing when neither was
 * passed, so the row renders exactly what it rendered before.
 *
 * @param slot - The default slot's render function, when the caller passed one.
 * @param prop - The `children` prop.
 * @returns The child nodes.
 */
const contentChildren = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | undefined,
): VNodeChild[] => {
  if (slot) return slot()
  return prop !== undefined && prop !== null ? [prop] : []
}

/**
 * One entry in an activity feed.
 *
 * Shape: `[avatar|icon] [actor verb target · timestamp] [body]`. The leading
 * column renders the item's `icon` when supplied, otherwise an `<Avatar>` for
 * `avatarSrc`, otherwise nothing — React's `icon ?? (avatarSrc ? … : null)`.
 *
 * @param props - Component props (see {@link ActivityFeedItemProps}).
 * @returns The activity row component.
 */
export const ActivityFeedItem = defineComponent({
  name: 'ActivityFeedItem',
  props: {
    item: { type: Object as PropType<ActivityFeedItemData>, required: true },
    className: { type: String, default: undefined },
    // The component's children (React's `{children}`): node-valued, so `null`
    // accepts any runtime type — the default slot still renders them as well.
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode => {
      const { item } = props
      const leading =
        item.icon != null
          ? [item.icon]
          : item.avatarSrc
            ? [h(Avatar, { src: item.avatarSrc, size: 'sm' })]
            : []

      return h(
        'article',
        { class: cm.cn(cm.flex({ align: 'start', gap: 'sm' }), props.className) },
        [
          h('div', { class: cm.shrink0 }, leading),
          h('div', { class: cm.cn(cm.flex1, cm.stack(1 as const)) }, [
            h('div', { class: cm.cn(cm.textSize('sm')) }, [
              h('span', { class: cm.fontWeight('semibold') }, [item.actor]),
              ' ',
              item.verb,
              ' ',
              item.target ? h('span', { class: cm.fontWeight('medium') }, [item.target]) : null,
              h('span', { class: cm.cn(cm.sp('ml', 2), cm.textSize('xs')) }, [
                ' · ',
                item.timestamp,
              ]),
            ]),
            item.body ? h('div', { class: cm.textSize('sm') }, [item.body]) : null,
          ]),
          ...contentChildren(slots.default, props.children),
        ],
      )
    }
  },
})
