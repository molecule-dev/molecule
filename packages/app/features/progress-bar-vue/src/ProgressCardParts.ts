/**
 * Compound sub-components for {@link ProgressCard} — Vue counterparts of
 * `@molecule/app-progress-bar-react`'s `ProgressCard*` parts.
 *
 * @module
 */

import { defineComponent, h, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'

const resolveChildren = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | null | undefined,
): VNodeChild[] => {
  if (slot) return slot()
  return prop !== undefined && prop !== null ? [prop] : []
}

/** Header row for a progress card's heading group and value display. */
export const ProgressCardHeader = defineComponent({
  name: 'ProgressCardHeader',
  props: {
    className: String,
    dataMolId: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        {
          class: cm.cn(cm.flex({ justify: 'between', align: 'start', gap: 'sm' }), props.className),
          'data-mol-id': props.dataMolId,
        },
        resolveChildren(slots.default, props.children),
      )
  },
})

/** Group for the card's leading icon and title/description stack. */
export const ProgressCardHeading = defineComponent({
  name: 'ProgressCardHeading',
  props: {
    className: String,
    dataMolId: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        {
          class: cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className),
          'data-mol-id': props.dataMolId,
        },
        resolveChildren(slots.default, props.children),
      )
  },
})

/** Title heading inside a progress card. */
export const ProgressCardTitle = defineComponent({
  name: 'ProgressCardTitle',
  props: {
    id: String,
    className: String,
    dataMolId: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'h3',
        {
          id: props.id,
          class: cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), props.className),
          'data-mol-id': props.dataMolId,
        },
        resolveChildren(slots.default, props.children),
      )
  },
})

/** Supporting description below the title inside a progress card. */
export const ProgressCardDescription = defineComponent({
  name: 'ProgressCardDescription',
  props: {
    id: String,
    className: String,
    dataMolId: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'p',
        {
          id: props.id,
          class: cm.cn(cm.textSize('sm'), props.className),
          'data-mol-id': props.dataMolId,
        },
        resolveChildren(slots.default, props.children),
      )
  },
})

/** Value display on the right side of a progress card header. */
export const ProgressCardValue = defineComponent({
  name: 'ProgressCardValue',
  props: {
    className: String,
    dataMolId: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'span',
        {
          class: cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), props.className),
          'data-mol-id': props.dataMolId,
        },
        resolveChildren(slots.default, props.children),
      )
  },
})

/** Footer row below the progress bar for metadata or actions. */
export const ProgressCardFooter = defineComponent({
  name: 'ProgressCardFooter',
  props: {
    className: String,
    dataMolId: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        {
          class: cm.cn(
            cm.flex({ justify: 'between', align: 'center', gap: 'sm' }),
            props.className,
          ),
          'data-mol-id': props.dataMolId,
        },
        resolveChildren(slots.default, props.children),
      )
  },
})
