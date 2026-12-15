/**
 * Vue presence dot: a tiny unread / presence indicator.
 *
 * Vue counterpart of `@molecule/app-notification-badge-react`'s
 * `NotificationDot` — the same props (React names), the same DOM for the
 * same input.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNode } from 'vue'

import { getClassMap } from '@molecule/app-ui'

import type { NotificationDotProps } from './types.js'
import { variantBackground } from './variantBackground.js'

/**
 * Tiny unread / presence indicator. For counted badges use
 * `<NotificationBadge>`.
 *
 * @param props - Component props (see {@link NotificationDotProps}).
 * @returns The dot component, or nothing when `visible` is false.
 */
export const NotificationDot = defineComponent({
  name: 'NotificationDot',
  props: {
    children: null,
    visible: { type: Boolean, default: true },
    variant: {
      type: String as PropType<NonNullable<NotificationDotProps['variant']>>,
      default: 'error',
    },
    size: { type: Number, default: 8 },
    position: {
      type: String as PropType<NonNullable<NotificationDotProps['position']>>,
      default: 'inline',
    },
    className: { type: String, default: undefined },
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode | null => {
      if (!props.visible) return null
      const style: Record<string, string> =
        props.position === 'corner'
          ? {
              position: 'absolute',
              top: '2px',
              right: '2px',
              width: `${props.size}px`,
              height: `${props.size}px`,
            }
          : { display: 'inline-block', width: `${props.size}px`, height: `${props.size}px` }
      return h(
        'span',
        {
          'aria-hidden': 'true',
          class: cm.cn(cm.roundedFull, variantBackground(cm, props.variant), props.className),
          style,
        },
        slots.default?.() ?? (props.children == null ? [] : [props.children]),
      )
    }
  },
})
