/**
 * Vue message bubble: avatar, author row, body, and optional
 * attachments/reactions/thread rows.
 *
 * Vue counterpart of `@molecule/app-message-bubble-react`'s `MessageBubble` —
 * the same props (React names), the same DOM for the same input.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Avatar } from '@molecule/app-ui-vue'
import { toChildArray } from '@molecule/app-vue'

import { MessageMeta } from './MessageMeta.js'
import type { MessageData } from './types.js'

/**
 * Renders a node-valued message field, or nothing when React's truthiness
 * would hide it.
 *
 * @param value - The field value.
 * @returns The children to render.
 */
const node = (value: VNodeChild | null | undefined): VNodeChild[] => (value != null ? [value] : [])

/**
 * One message in a chat thread — avatar, author/timestamp row, body, plus
 * optional attachments/reactions/thread indicator passed in via
 * `message.attachments` / `message.reactions` / `message.thread`.
 *
 * `isSelf` flips the row direction so the viewer's own messages appear on
 * the right — no bubble background/tint is applied; style the body via
 * `className` if you want classic chat bubbles.
 *
 * @param props - Component props (see {@link MessageBubbleProps}).
 * @returns The message bubble component.
 */
export const MessageBubble = defineComponent({
  name: 'MessageBubble',
  props: {
    children: null,
    message: Object as PropType<MessageData>,
    isSelf: {
      type: Boolean,
      default: false,
    },
    showMeta: {
      type: Boolean,
      default: true,
    },
    className: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode => {
      const defaultChildren = slots.default
        ? toChildArray(slots.default())
        : toChildArray(props.children)
      const message = props.message
      return h(
        'article',
        {
          class: cm.cn(
            cm.flex({
              align: 'start',
              gap: 'sm',
              direction: props.isSelf ? 'row-reverse' : 'row',
            }),
            props.className,
          ),
        },
        message
          ? [
              h('div', { class: cm.shrink0 }, [
                h(Avatar, {
                  src: message.author.avatarSrc,
                  alt: message.author.name,
                  name: message.author.name,
                  size: 'sm',
                }),
              ]),
              h('div', { class: cm.cn(cm.flex1, cm.stack(1)) }, [
                props.showMeta
                  ? h(MessageMeta, { author: message.author.name, timestamp: message.timestamp })
                  : null,
                h('div', { class: cm.cn(cm.sp('p', 3)) }, node(message.body)),
                ...(message.attachments
                  ? [h('div', { class: cm.sp('mt', 1) }, node(message.attachments))]
                  : []),
                ...(message.reactions
                  ? [h('div', { class: cm.sp('mt', 1) }, node(message.reactions))]
                  : []),
                ...(message.thread
                  ? [h('div', { class: cm.sp('mt', 1) }, node(message.thread))]
                  : []),
                ...defaultChildren,
              ]),
            ]
          : defaultChildren,
      )
    }
  },
})
