/**
 * Compound sub-components for {@link SubscriptionPlanCard}.
 *
 * @module
 */

import { defineComponent, h, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

/**
 * Renders a subscription plan card region's content on its styled root.
 *
 * @param tag - The root element tag.
 * @param className - The merged classes.
 * @param dataMolId - Optional `data-mol-id` attribute.
 * @param children - The region's content.
 * @returns The rendered region VNode.
 */
function renderRegion(
  tag: 'header' | 'span' | 'h3' | 'p' | 'div' | 'ul',
  className: string,
  dataMolId: string | undefined,
  children: VNodeChild,
): VNode {
  return h(tag, { class: className, 'data-mol-id': dataMolId }, toChildArray(children))
}

/** Header container for {@link SubscriptionPlanCard}. */
export const SubscriptionPlanCardHeader = defineComponent({
  name: 'SubscriptionPlanCardHeader',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      renderRegion(
        'header',
        cm.cn(cm.stack(1 as const), props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})

/** Badge label for {@link SubscriptionPlanCard}. */
export const SubscriptionPlanCardBadge = defineComponent({
  name: 'SubscriptionPlanCardBadge',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      renderRegion(
        'span',
        cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})

/** Plan name heading for {@link SubscriptionPlanCard}. */
export const SubscriptionPlanCardTitle = defineComponent({
  name: 'SubscriptionPlanCardTitle',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      renderRegion(
        'h3',
        cm.cn(cm.textSize('xl'), cm.fontWeight('bold'), props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})

/** Plan description paragraph for {@link SubscriptionPlanCard}. */
export const SubscriptionPlanCardDescription = defineComponent({
  name: 'SubscriptionPlanCardDescription',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      renderRegion(
        'p',
        cm.cn(cm.textSize('sm'), props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})

/** Baseline-aligned price row for {@link SubscriptionPlanCard}. */
export const SubscriptionPlanCardPrice = defineComponent({
  name: 'SubscriptionPlanCardPrice',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      renderRegion(
        'div',
        cm.cn(cm.flex({ align: 'baseline', gap: 'xs' }), props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})

/** Primary price amount text for {@link SubscriptionPlanCard}. */
export const SubscriptionPlanCardAmount = defineComponent({
  name: 'SubscriptionPlanCardAmount',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      renderRegion(
        'span',
        cm.cn(cm.textSize('4xl'), cm.fontWeight('bold'), props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})

/** Billing interval label for {@link SubscriptionPlanCard}. */
export const SubscriptionPlanCardInterval = defineComponent({
  name: 'SubscriptionPlanCardInterval',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      renderRegion(
        'span',
        cm.cn(cm.textSize('sm'), props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})

/** Feature checklist container for {@link SubscriptionPlanCard}. */
export const SubscriptionPlanCardFeatures = defineComponent({
  name: 'SubscriptionPlanCardFeatures',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      renderRegion(
        'ul',
        cm.cn(cm.stack(2), props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})

/** Footer / CTA container for {@link SubscriptionPlanCard}. */
export const SubscriptionPlanCardFooter = defineComponent({
  name: 'SubscriptionPlanCardFooter',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      renderRegion(
        'div',
        cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className),
        props.dataMolId,
        slots.default ? slots.default() : props.children,
      )
  },
})
