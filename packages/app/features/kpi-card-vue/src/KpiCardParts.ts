import { defineComponent, h, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

/**
 * Renders a KPI region's content on its styled root.
 * @param tag - The root tag.
 * @param className - The merged classes.
 * @param dataMolId - The optional selector on the root.
 * @param children - The region's content.
 * @returns The rendered region.
 */
function renderRegion(
  tag: 'div' | 'span',
  className: string,
  dataMolId: string | undefined,
  children: VNodeChild,
): VNode {
  return h(tag, { class: className, 'data-mol-id': dataMolId }, toChildArray(children))
}

/** Header row for a metric label and actions. */
export const KpiCardHeader = defineComponent({
  name: 'KpiCardHeader',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      return renderRegion(
        'div',
        cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }), props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
    }
  },
})

/** Group for the metric icon and title. */
export const KpiCardHeading = defineComponent({
  name: 'KpiCardHeading',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      return renderRegion(
        'div',
        cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
    }
  },
})

/** Container for a leading metric icon. */
export const KpiCardIcon = defineComponent({
  name: 'KpiCardIcon',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      return renderRegion(
        'span',
        cm.cn(cm.shrink0, props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
    }
  },
})

/** Label for the metric. */
export const KpiCardTitle = defineComponent({
  name: 'KpiCardTitle',
  props: {
    children: null,
    className: String,
    dataMolId: String,
    upperLabel: Boolean,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const labelClass = props.upperLabel
        ? cm.cn(cm.textSize('xs'), cm.fontWeight('bold'), cm.kpiCardTitleUppercase)
        : cm.cn(cm.textSize('sm'), cm.fontWeight('medium'))
      return renderRegion(
        'span',
        cm.cn(labelClass, props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
    }
  },
})

/** Group for the card's actions. */
export const KpiCardActions = defineComponent({
  name: 'KpiCardActions',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      return renderRegion(
        'div',
        cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
    }
  },
})

/** Primary metric value. */
export const KpiCardValue = defineComponent({
  name: 'KpiCardValue',
  props: {
    children: null,
    className: String,
    dataMolId: String,
    emphasizeValue: Boolean,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      return renderRegion(
        'div',
        cm.cn(
          cm.textSize('3xl'),
          cm.fontWeight(props.emphasizeValue ? 'extrabold' : 'bold'),
          props.className,
        ),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
    }
  },
})

/** Footer row for trend and supporting text. */
export const KpiCardFooter = defineComponent({
  name: 'KpiCardFooter',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      return renderRegion(
        'div',
        cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
    }
  },
})

/** Supporting text for the metric. */
export const KpiCardSubtitle = defineComponent({
  name: 'KpiCardSubtitle',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      return renderRegion(
        'span',
        cm.cn(cm.textSize('sm'), props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
    }
  },
})
