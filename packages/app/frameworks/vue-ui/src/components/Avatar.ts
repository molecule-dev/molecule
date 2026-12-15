/**
 * Vue Avatar UI component with UIClassMap-driven styling.
 *
 * @module
 */

import { defineComponent, h, type PropType, ref, type VNode } from 'vue'

import { getIcon, type IconName } from '@molecule/app-icons'
import type { AvatarProps, Size } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { toChildArray, useTranslation } from '@molecule/app-vue'

import { childProp, classOf, defaultChildren, restAttrs, styleOf } from '../utilities/attrs.js'
import { useElementRef } from '../utilities/elementRef.js'
import { getInitials } from '../utilities/initials.js'
import { setDisplayName } from './displayName.js'

/**
 * Renders the decorative fallback glyph, mirroring `renderIcon` from
 * `@molecule/app-ui-react` exactly: `aria-hidden` + `focusable="false"` so
 * screen readers skip it, with stroke styling forwarded from the bonded icon
 * set.
 *
 * @param name - Icon name from the bonded set.
 * @param className - CSS class for sizing.
 * @returns The icon VNode.
 */
function renderFallbackIcon(name: IconName, className?: string): VNode {
  const icon = getIcon(name)
  return h(
    'svg',
    {
      xmlns: 'http://www.w3.org/2000/svg',
      'aria-hidden': 'true',
      focusable: 'false',
      class: className,
      viewBox: icon.viewBox || '0 0 20 20',
      fill: icon.fill || 'currentColor',
      stroke: icon.stroke,
      'stroke-width': icon.strokeWidth,
      'stroke-linecap': icon.strokeLinecap,
      'stroke-linejoin': icon.strokeLinejoin,
    },
    icon.paths.map((p) =>
      h('path', {
        d: p.d,
        'fill-rule': p.fillRule,
        'clip-rule': p.clipRule,
      }),
    ),
  )
}

/**
 * Vue Avatar UI component with UIClassMap-driven styling.
 *
 * Faithful port of `@molecule/app-ui-react`'s Avatar: renders the `src`
 * image until it fails to load, then falls back to custom fallback content,
 * the name's initials, or the user glyph — styled by `cm.avatar({ size })`,
 * with `cm.avatarSquare` when `rounded` is false and the numeric size as
 * inline `width`/`height`.
 */
export const Avatar = defineComponent({
  name: 'MAvatar',
  inheritAttrs: false,
  props: {
    src: String,
    alt: String,
    name: String,
    size: {
      type: [String, Number] as PropType<Size | number>,
      default: 'md',
    },
    rounded: {
      type: Boolean,
      default: true,
    },
    fallback: childProp,
    children: childProp,
    className: String,
    style: [String, Object] as PropType<AvatarProps['style']>,
    testId: String,
  },
  setup(props, { attrs, slots, expose }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    const imageError = ref(false)
    const element = useElementRef<HTMLDivElement>(expose)

    return () => {
      const showFallback = !props.src || imageError.value

      const avatarSize = typeof props.size === 'number' ? undefined : props.size
      const containerClasses = cm.cn(
        cm.avatar({ size: avatarSize }),
        !props.rounded && cm.avatarSquare,
        ...classOf(props.className, attrs),
      )

      // React appends `px` to numeric width/height style values; Vue's
      // style binding does not, so build the px strings explicitly.
      const customSize =
        typeof props.size === 'number'
          ? { width: `${props.size}px`, height: `${props.size}px` }
          : undefined

      const customFallback = props.fallback ?? slots.fallback?.()
      const fallback = toChildArray(customFallback).length > 0 ? customFallback : undefined

      return h(
        'div',
        {
          ref: element,
          class: containerClasses,
          style: styleOf(props.style, attrs, customSize),
          'data-testid': props.testId,
          ...restAttrs(attrs),
        },
        [
          !showFallback
            ? h('img', {
                src: props.src,
                alt:
                  props.alt ||
                  props.name ||
                  t('ui.avatar.alt', undefined, { defaultValue: 'Avatar' }),
                class: cm.avatarImage,
                onError: () => {
                  imageError.value = true
                },
              })
            : h('div', { class: cm.avatarFallback }, [
                fallback
                  ? fallback
                  : props.name
                    ? h('span', { class: cm.avatarInitials }, getInitials(props.name))
                    : renderFallbackIcon('user', cm.avatarFallbackIcon),
              ]),
          ...(defaultChildren(slots.default, props.children) ?? []),
        ],
      )
    }
  },
})

setDisplayName(Avatar, 'Avatar')
