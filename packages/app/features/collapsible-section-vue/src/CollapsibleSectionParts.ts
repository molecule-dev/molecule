/**
 * Vue composable sub-components for {@link CollapsibleSection}: header row,
 * title heading, actions container, and body container.
 *
 * @module
 */

import { defineComponent, h, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'

/** Header row container for {@link CollapsibleSection}. */
export const CollapsibleSectionHeader = defineComponent({
  name: 'CollapsibleSectionHeader',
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
            cm.flex({ align: 'center', justify: 'between', gap: 'sm' }),
            cm.w('full'),
            cm.textSize('sm'),
            cm.fontWeight('semibold'),
            props.className,
          ),
        },
        defaultChildren,
      )
    }
  },
})

/** Section title heading for {@link CollapsibleSection}. */
export const CollapsibleSectionTitle = defineComponent({
  name: 'CollapsibleSectionTitle',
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
          class: cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), props.className),
        },
        defaultChildren,
      )
    }
  },
})

/** Right-side actions container for {@link CollapsibleSection}. */
export const CollapsibleSectionActions = defineComponent({
  name: 'CollapsibleSectionActions',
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
          class: cm.cn(cm.shrink0, props.className),
        },
        defaultChildren,
      )
    }
  },
})

/** Body container for {@link CollapsibleSection}. */
export const CollapsibleSectionBody = defineComponent({
  name: 'CollapsibleSectionBody',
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
          class: cm.cn(props.className) || undefined,
        },
        defaultChildren,
      )
    }
  },
})
