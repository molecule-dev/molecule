/**
 * Vue composable sub-components for {@link ComparisonRow}: header stack, label,
 * period sub-label, values row, current value, previous value, and delta chip.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNode, type VNodeChild } from 'vue'

import type { ColorVariant } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

/** Left-side label/period stack for {@link ComparisonRow}. */
export const ComparisonRowHeader = defineComponent({
  name: 'ComparisonRowHeader',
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
        { 'data-mol-id': props.dataMolId, class: cm.cn(cm.stack(0), props.className) },
        defaultChildren,
      )
    }
  },
})

/** Metric label for {@link ComparisonRow}. */
export const ComparisonRowLabel = defineComponent({
  name: 'ComparisonRowLabel',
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
        'span',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), props.className),
        },
        defaultChildren,
      )
    }
  },
})

/** Supporting period label for {@link ComparisonRow}. */
export const ComparisonRowPeriod = defineComponent({
  name: 'ComparisonRowPeriod',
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
        'span',
        { 'data-mol-id': props.dataMolId, class: cm.cn(cm.textSize('xs'), props.className) },
        defaultChildren,
      )
    }
  },
})

/** Right-side baseline-aligned values row for {@link ComparisonRow}. */
export const ComparisonRowValues = defineComponent({
  name: 'ComparisonRowValues',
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
          class: cm.cn(cm.flex({ align: 'baseline', gap: 'sm' }), props.className),
        },
        defaultChildren,
      )
    }
  },
})

/** Primary current-period value for {@link ComparisonRow}. */
export const ComparisonRowValue = defineComponent({
  name: 'ComparisonRowValue',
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
        'span',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.textSize('lg'), cm.fontWeight('bold'), props.className),
        },
        defaultChildren,
      )
    }
  },
})

/** Muted, struck-through previous-period value for {@link ComparisonRow}. */
export const ComparisonRowPrevious = defineComponent({
  name: 'ComparisonRowPrevious',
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
        'span',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.textSize('xs'), props.className),
          style: { textDecoration: 'line-through', opacity: 0.6 },
        },
        defaultChildren,
      )
    }
  },
})

/** Delta indicator chip for {@link ComparisonRow}. */
export const ComparisonRowDelta = defineComponent({
  name: 'ComparisonRowDelta',
  inheritAttrs: false,
  props: {
    children: null,
    className: String,
    dataMolId: String,
    tone: { type: String as PropType<ColorVariant>, default: undefined },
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
        'span',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(
            cm.textSize('xs'),
            cm.fontWeight('semibold'),
            props.tone ? cm.textTone(props.tone) : undefined,
            props.className,
          ),
        },
        defaultChildren,
      )
    }
  },
})
