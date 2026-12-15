/**
 * Vue composable sub-components for {@link NewsletterSignup}: title,
 * description, error alert, and success wrapper.
 *
 * @module
 */

import { defineComponent, h, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

/**
 * Resolves default slot content or `children` prop as a VNodeChild array.
 *
 * @param slot - Default slot function when passed.
 * @param prop - Explicit `children` prop when passed.
 * @returns Renderable child nodes.
 */
const childrenOf = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | null | undefined,
): VNodeChild[] => (slot ? toChildArray(slot()) : toChildArray(prop))

/**
 * Form heading for {@link NewsletterSignup}.
 *
 * @param props - Component props (see {@link NewsletterSignupTitleProps}).
 * @returns The heading component.
 */
export const NewsletterSignupTitle = defineComponent({
  name: 'NewsletterSignupTitle',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNodeChild =>
      h(
        'h4',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), props.className),
        },
        childrenOf(slots.default, props.children),
      )
  },
})

/**
 * Supporting description copy for {@link NewsletterSignup}.
 *
 * @param props - Component props (see {@link NewsletterSignupDescriptionProps}).
 * @returns The description paragraph component.
 */
export const NewsletterSignupDescription = defineComponent({
  name: 'NewsletterSignupDescription',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNodeChild =>
      h(
        'p',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.textSize('sm'), props.className),
        },
        childrenOf(slots.default, props.children),
      )
  },
})

/**
 * Subscription error alert for {@link NewsletterSignup}.
 *
 * @param props - Component props (see {@link NewsletterSignupErrorProps}).
 * @returns The error alert component.
 */
export const NewsletterSignupError = defineComponent({
  name: 'NewsletterSignupError',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNodeChild =>
      h(
        'p',
        {
          role: 'alert',
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.textSize('sm'), props.className),
        },
        childrenOf(slots.default, props.children),
      )
  },
})

/**
 * Success state container for {@link NewsletterSignup}.
 *
 * @param props - Component props (see {@link NewsletterSignupSuccessProps}).
 * @returns The success wrapper component.
 */
export const NewsletterSignupSuccess = defineComponent({
  name: 'NewsletterSignupSuccess',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNodeChild =>
      h(
        'div',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(props.className) || undefined,
        },
        childrenOf(slots.default, props.children),
      )
  },
})
