import { defineComponent, h } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

/** Integration icon or logo. */
export const IntegrationCardIcon = defineComponent({
  name: 'IntegrationCardIcon',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'div',
        {
          class: cm.cn(cm.shrink0, props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** Main content column. */
export const IntegrationCardBody = defineComponent({
  name: 'IntegrationCardBody',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'div',
        {
          class: cm.cn(cm.flex1, cm.stack(2), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** Integration heading. */
export const IntegrationCardTitle = defineComponent({
  name: 'IntegrationCardTitle',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'h3',
        {
          class: cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** Supporting description. */
export const IntegrationCardDescription = defineComponent({
  name: 'IntegrationCardDescription',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'p',
        {
          class: cm.cn(cm.textSize('sm'), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** Connection status and actions. */
export const IntegrationCardActions = defineComponent({
  name: 'IntegrationCardActions',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'div',
        {
          class: cm.cn(
            cm.flex({ align: 'center', justify: 'between', gap: 'sm' }),
            props.className,
          ),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})
