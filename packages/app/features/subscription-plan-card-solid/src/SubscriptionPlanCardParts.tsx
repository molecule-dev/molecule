/**
 * Compound sub-components for {@link SubscriptionPlanCard}.
 *
 * @module
 */

import type { Component } from 'solid-js'

import { getClassMap } from '@molecule/app-ui'

import type {
  SubscriptionPlanCardAmountProps,
  SubscriptionPlanCardBadgeProps,
  SubscriptionPlanCardDescriptionProps,
  SubscriptionPlanCardFeaturesProps,
  SubscriptionPlanCardFooterProps,
  SubscriptionPlanCardHeaderProps,
  SubscriptionPlanCardIntervalProps,
  SubscriptionPlanCardPriceProps,
  SubscriptionPlanCardTitleProps,
} from './types.js'

/** Header container for {@link SubscriptionPlanCard}. */
export const SubscriptionPlanCardHeader: Component<SubscriptionPlanCardHeaderProps> = (props) => {
  const cm = getClassMap()
  return (
    <header class={cm.cn(cm.stack(1 as const), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </header>
  )
}

/** Badge label for {@link SubscriptionPlanCard}. */
export const SubscriptionPlanCardBadge: Component<SubscriptionPlanCardBadgeProps> = (props) => {
  const cm = getClassMap()
  return (
    <span
      class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </span>
  )
}

/** Plan name heading for {@link SubscriptionPlanCard}. */
export const SubscriptionPlanCardTitle: Component<SubscriptionPlanCardTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <h3
      class={cm.cn(cm.textSize('xl'), cm.fontWeight('bold'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </h3>
  )
}

/** Plan description paragraph for {@link SubscriptionPlanCard}. */
export const SubscriptionPlanCardDescription: Component<SubscriptionPlanCardDescriptionProps> = (
  props,
) => {
  const cm = getClassMap()
  return (
    <p class={cm.cn(cm.textSize('sm'), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </p>
  )
}

/** Baseline-aligned price row for {@link SubscriptionPlanCard}. */
export const SubscriptionPlanCardPrice: Component<SubscriptionPlanCardPriceProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.flex({ align: 'baseline', gap: 'xs' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/** Primary price amount text for {@link SubscriptionPlanCard}. */
export const SubscriptionPlanCardAmount: Component<SubscriptionPlanCardAmountProps> = (props) => {
  const cm = getClassMap()
  return (
    <span
      class={cm.cn(cm.textSize('4xl'), cm.fontWeight('bold'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </span>
  )
}

/** Billing interval label for {@link SubscriptionPlanCard}. */
export const SubscriptionPlanCardInterval: Component<SubscriptionPlanCardIntervalProps> = (
  props,
) => {
  const cm = getClassMap()
  return (
    <span class={cm.cn(cm.textSize('sm'), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </span>
  )
}

/** Feature checklist container for {@link SubscriptionPlanCard}. */
export const SubscriptionPlanCardFeatures: Component<SubscriptionPlanCardFeaturesProps> = (
  props,
) => {
  const cm = getClassMap()
  return (
    <ul class={cm.cn(cm.stack(2), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </ul>
  )
}

/** Footer / CTA container for {@link SubscriptionPlanCard}. */
export const SubscriptionPlanCardFooter: Component<SubscriptionPlanCardFooterProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}
