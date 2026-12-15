/**
 * Vue composable sub-components for {@link ChatbotTester}: bot-picker bar,
 * empty-state region, and error alert region.
 *
 * @module
 */

import { defineComponent, h, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'

/** Top bar container for bot-selection controls in {@link ChatbotTester}. */
export const ChatbotTesterBotBar = defineComponent({
  name: 'ChatbotTesterBotBar',
  inheritAttrs: false,
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const defaultChildren: VNodeChild[] = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'div',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(
            cm.flex({ align: 'center' }),
            cm.sp('px', 6),
            cm.sp('py', 3),
            cm.chatbotTesterBotBar,
            props.className,
          ),
        },
        defaultChildren,
      )
    }
  },
})

/** Centered empty-state region for {@link ChatbotTester}. */
export const ChatbotTesterEmptyState = defineComponent({
  name: 'ChatbotTesterEmptyState',
  inheritAttrs: false,
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const defaultChildren: VNodeChild[] = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'div',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.flex1, cm.flex({ align: 'center', justify: 'center' }), props.className),
        },
        defaultChildren,
      )
    }
  },
})

/** Error alert region for {@link ChatbotTester}. */
export const ChatbotTesterError = defineComponent({
  name: 'ChatbotTesterError',
  inheritAttrs: false,
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const defaultChildren: VNodeChild[] = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'p',
        {
          role: 'alert',
          'data-mol-id': props.dataMolId,
          class: cm.cn(
            cm.textSize('sm'),
            cm.sp('px', 6),
            cm.sp('py', 2),
            cm.textError,
            props.className,
          ),
        },
        defaultChildren,
      )
    }
  },
})
