/**
 * Composable child of `ChatPanel` that places a custom chip or control inside
 * the composer's work tray (`WorkCard`), beside the plan, background-task,
 * tests, and commit strips. Automatically opens the tray when mounted and hides
 * when a composer popup menu is open. Outside a `ChatPanel`, renders inline.
 *
 * Vue counterpart of `@molecule/app-ide-react`'s `ChatWorkTrayItem`: same prop
 * names, same DOM (`<span data-mol-id="chat-work-tray-item">`), and same
 * teleport/fallback behavior.
 *
 * @module
 */

import { defineComponent, h, inject, onMounted, onUnmounted, Teleport, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'

import { childrenProp, content } from '../composition.js'
import { ChatWorkTrayContext } from '../context/chat-work-tray.js'

/** Props for {@link ChatWorkTrayItem}. */
export interface ChatWorkTrayItemProps {
  /** Chip or status control rendered inside the chat work tray above the composer. */
  children?: VNodeChild
  /** Additional classes applied to the item wrapper. */
  className?: string
}

/**
 * Composable child of `ChatPanel` that places a custom chip or control inside
 * the composer's work tray (`WorkCard`), beside the plan, background-task,
 * tests, and commit strips. Automatically opens the tray when mounted and hides
 * when a composer popup menu is open. Outside a `ChatPanel`, renders inline.
 */
export const ChatWorkTrayItem = defineComponent({
  name: 'ChatWorkTrayItem',
  props: {
    /** Additional classes applied to the item wrapper. */
    className: String,
    /** Chip or status control rendered inside the chat work tray above the composer. */
    children: childrenProp,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const host = inject(ChatWorkTrayContext, null)
    let unregister: (() => void) | undefined

    onMounted(() => {
      unregister = host?.registerItem()
    })

    onUnmounted(() => {
      unregister?.()
      unregister = undefined
    })

    return (): VNodeChild => {
      const item = h(
        'span',
        {
          'data-mol-id': 'chat-work-tray-item',
          class: cm.cn(props.className) || undefined,
          style: { display: 'inline-flex', alignItems: 'center', gap: '6px', flexShrink: '0' },
        },
        content(slots.default, props.children),
      )

      if (!host) return item
      const target = host.trayEl.value
      if (!target) return null
      return h(Teleport, { to: target }, [item])
    }
  },
})
