/**
 * Vue composable sub-components for {@link ContactForm}: header, title,
 * description, error alert, and success wrapper.
 *
 * @module
 */

import { defineComponent, h, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'

/** Header region for {@link ContactForm}. */
export const ContactFormHeader = defineComponent({
  name: 'ContactFormHeader',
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
        'header',
        { 'data-mol-id': props.dataMolId, class: cm.cn(cm.stack(1), props.className) },
        defaultChildren,
      )
    }
  },
})

/** Form heading for {@link ContactForm}. */
export const ContactFormTitle = defineComponent({
  name: 'ContactFormTitle',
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
        'h3',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.textSize('lg'), cm.fontWeight('semibold'), props.className),
        },
        defaultChildren,
      )
    }
  },
})

/** Supporting description copy for {@link ContactForm}. */
export const ContactFormDescription = defineComponent({
  name: 'ContactFormDescription',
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
        { 'data-mol-id': props.dataMolId, class: cm.cn(cm.textSize('sm'), props.className) },
        defaultChildren,
      )
    }
  },
})

/** Submission error alert for {@link ContactForm}. */
export const ContactFormError = defineComponent({
  name: 'ContactFormError',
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
          class: cm.cn(cm.textSize('sm'), props.className),
        },
        defaultChildren,
      )
    }
  },
})

/** Success state container for {@link ContactForm}. */
export const ContactFormSuccess = defineComponent({
  name: 'ContactFormSuccess',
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
        { 'data-mol-id': props.dataMolId, class: cm.cn(props.className) || undefined },
        defaultChildren,
      )
    }
  },
})
