import type { Component } from 'solid-js'
import { Dynamic } from 'solid-js/web'

import { getClassMap } from '@molecule/app-ui'

import type {
  KpiCardActionsProps,
  KpiCardFooterProps,
  KpiCardHeaderProps,
  KpiCardHeadingProps,
  KpiCardIconProps,
  KpiCardSubtitleProps,
  KpiCardTitleProps,
  KpiCardValueProps,
} from './types.js'

/**
 * Header row for a metric label and actions.
 * @param props - Region content and styling.
 * @returns The rendered region.
 */
export const KpiCardHeader: Component<KpiCardHeaderProps> = (props) => {
  const cm = getClassMap()
  return (
    <Dynamic
      component="div"
      class={cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </Dynamic>
  )
}

/**
 * Group for the metric icon and title.
 * @param props - Region content and styling.
 * @returns The rendered region.
 */
export const KpiCardHeading: Component<KpiCardHeadingProps> = (props) => {
  const cm = getClassMap()
  return (
    <Dynamic
      component="div"
      class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </Dynamic>
  )
}

/**
 * Container for a leading metric icon.
 * @param props - Region content and styling.
 * @returns The rendered region.
 */
export const KpiCardIcon: Component<KpiCardIconProps> = (props) => {
  const cm = getClassMap()
  return (
    <Dynamic
      component="span"
      class={cm.cn(cm.shrink0, props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </Dynamic>
  )
}

/**
 * Group for the card's actions.
 * @param props - Region content and styling.
 * @returns The rendered region.
 */
export const KpiCardActions: Component<KpiCardActionsProps> = (props) => {
  const cm = getClassMap()
  return (
    <Dynamic
      component="div"
      class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </Dynamic>
  )
}

/**
 * Footer row for trend and supporting text.
 * @param props - Region content and styling.
 * @returns The rendered region.
 */
export const KpiCardFooter: Component<KpiCardFooterProps> = (props) => {
  const cm = getClassMap()
  return (
    <Dynamic
      component="div"
      class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </Dynamic>
  )
}

/**
 * Supporting text for the metric.
 * @param props - Region content and styling.
 * @returns The rendered region.
 */
export const KpiCardSubtitle: Component<KpiCardSubtitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <Dynamic
      component="span"
      class={cm.cn(cm.textSize('sm'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </Dynamic>
  )
}

/**
 * Label for the metric.
 * @param props - Title content and styling.
 * @returns The rendered title.
 */
export const KpiCardTitle: Component<KpiCardTitleProps> = (props) => {
  const cm = getClassMap()
  const labelClass = (): string =>
    props.upperLabel
      ? cm.cn(cm.textSize('xs'), cm.fontWeight('bold'), cm.kpiCardTitleUppercase)
      : cm.cn(cm.textSize('sm'), cm.fontWeight('medium'))
  return (
    <Dynamic
      component="span"
      class={cm.cn(labelClass(), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </Dynamic>
  )
}

/**
 * Primary metric value.
 * @param props - Value content and styling.
 * @returns The rendered value.
 */
export const KpiCardValue: Component<KpiCardValueProps> = (props) => {
  const cm = getClassMap()
  return (
    <Dynamic
      component="div"
      class={cm.cn(
        cm.textSize('3xl'),
        cm.fontWeight(props.emphasizeValue ? 'extrabold' : 'bold'),
        props.className,
      )}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </Dynamic>
  )
}
