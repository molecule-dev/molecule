/**
 * Vue Button UI component with UIClassMap-driven styling.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNodeChild } from 'vue'

import type { ButtonProps, ButtonSize, ButtonVariant, ColorVariant } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

import { childProp, classOf, defaultChildren, restAttrs, styleOf } from '../utilities/attrs.js'
import { useElementRef } from '../utilities/elementRef.js'
import { setDisplayName } from './displayName.js'
import { Spinner } from './Spinner.js'

/**
 * Vue Button UI component with UIClassMap-driven styling.
 *
 * Faithful port of `@molecule/app-ui-react`'s Button. While `loading` is
 * true, the native button is disabled and marked busy.
 */
export const Button = defineComponent({
  name: 'MButton',
  inheritAttrs: false,
  props: {
    children: childProp,
    variant: {
      type: String as PropType<ButtonVariant>,
      default: 'solid',
    },
    color: {
      type: String as PropType<ColorVariant>,
      default: 'primary',
    },
    size: {
      type: String as PropType<ButtonSize>,
      default: 'md',
    },
    loading: {
      type: Boolean,
      default: false,
    },
    loadingText: String,
    fullWidth: {
      type: Boolean,
      default: false,
    },
    disabled: {
      type: Boolean,
      default: false,
    },
    type: {
      type: String as PropType<'button' | 'submit' | 'reset'>,
      default: 'button',
    },
    leftIcon: childProp,
    rightIcon: childProp,
    className: String,
    style: [String, Object] as PropType<ButtonProps['style']>,
    testId: String,
  },
  emits: { click: (_event: MouseEvent) => true },
  setup(props, { attrs, slots, emit, expose }) {
    const cm = getClassMap()
    const element = useElementRef<HTMLButtonElement>(expose)

    return () => {
      const classes = cm.cn(
        cm.button({
          variant: props.variant,
          color: props.color,
          size: props.size,
          fullWidth: props.fullWidth,
        }),
        ...classOf(props.className, attrs),
      )

      const leftIconNode = props.leftIcon ?? slots.leftIcon?.()
      const leftIcon = toChildArray(leftIconNode).length > 0 ? leftIconNode : undefined
      const rightIconNode = props.rightIcon ?? slots.rightIcon?.()
      const rightIcon = toChildArray(rightIconNode).length > 0 ? rightIconNode : undefined

      const children: VNodeChild[] = []
      if (props.loading) children.push(h(Spinner, { size: 'sm', className: cm.buttonIconLeft }))
      if (!props.loading && !!leftIcon)
        children.push(h('span', { class: cm.buttonIconLeft }, [leftIcon]))
      const label =
        props.loading && props.loadingText
          ? props.loadingText
          : defaultChildren(slots.default, props.children)
      if (label !== undefined) children.push(label)
      if (!props.loading && !!rightIcon)
        children.push(h('span', { class: cm.buttonIconRight }, [rightIcon]))

      return h(
        'button',
        {
          ref: element,
          type: props.type,
          class: classes,
          style: styleOf(props.style, attrs),
          'data-testid': props.testId,
          disabled: props.disabled || props.loading,
          onClick: (event: MouseEvent) => emit('click', event),
          ...restAttrs(attrs),
          'aria-busy': props.loading || (attrs['aria-busy'] ?? false),
        },
        children,
      )
    }
  },
})

setDisplayName(Button, 'Button')
