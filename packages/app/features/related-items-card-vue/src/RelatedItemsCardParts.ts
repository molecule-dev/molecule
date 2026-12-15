/**
 * Compound sub-components for {@link RelatedItemsCard} — Vue counterparts of
 * `@molecule/app-related-items-card-react`'s `RelatedItemsCard*` parts.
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

/** Header row for a related items card's heading group and actions. */
export const RelatedItemsCardHeader = defineComponent({
  name: 'RelatedItemsCardHeader',
  props: {
    className: String,
    dataMolId: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'header',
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

/** Group for the card's leading icon and title. */
export const RelatedItemsCardHeading = defineComponent({
  name: 'RelatedItemsCardHeading',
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

/** Title heading inside a related items card. */
export const RelatedItemsCardTitle = defineComponent({
  name: 'RelatedItemsCardTitle',
  props: {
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
          class: cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), props.className),
          'data-mol-id': props.dataMolId,
        },
        resolveChildren(slots.default, props.children),
      )
  },
})

/** Right-aligned group for header actions and links. */
export const RelatedItemsCardActions = defineComponent({
  name: 'RelatedItemsCardActions',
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

/** Stacked list container for related items. */
export const RelatedItemsCardList = defineComponent({
  name: 'RelatedItemsCardList',
  props: {
    className: String,
    dataMolId: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'ul',
        {
          class: cm.cn(cm.stack(2), props.className),
          'data-mol-id': props.dataMolId,
        },
        resolveChildren(slots.default, props.children),
      )
  },
})

/** Single item row inside a {@link RelatedItemsCardList}. */
export const RelatedItemsCardItem = defineComponent({
  name: 'RelatedItemsCardItem',
  props: {
    className: String,
    dataMolId: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'li',
        {
          class: cm.cn(props.className) || undefined,
          'data-mol-id': props.dataMolId,
        },
        resolveChildren(slots.default, props.children),
      )
  },
})

/** Empty state container inside a related items card. */
export const RelatedItemsCardEmpty = defineComponent({
  name: 'RelatedItemsCardEmpty',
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
          class: cm.cn(cm.textSize('sm'), props.className),
          'data-mol-id': props.dataMolId,
        },
        resolveChildren(slots.default, props.children),
      )
  },
})
