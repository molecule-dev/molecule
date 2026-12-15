import type { JSX } from 'solid-js'

import { getClassMap } from '@molecule/app-ui'

import type {
  IntegrationCardActionsProps,
  IntegrationCardBodyProps,
  IntegrationCardDescriptionProps,
  IntegrationCardIconProps,
  IntegrationCardTitleProps,
} from './types.js'

/**
 * Integration icon or logo.
 * @param props - Region content and styling.
 * @returns The rendered region.
 */
export function IntegrationCardIcon(props: IntegrationCardIconProps): JSX.Element {
  const cm = getClassMap()
  return (
    <div class={cm.cn(cm.shrink0, props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </div>
  )
}

/**
 * Main content column.
 * @param props - Region content and styling.
 * @returns The rendered region.
 */
export function IntegrationCardBody(props: IntegrationCardBodyProps): JSX.Element {
  const cm = getClassMap()
  return (
    <div class={cm.cn(cm.flex1, cm.stack(2), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </div>
  )
}

/**
 * Integration heading.
 * @param props - Region content and styling.
 * @returns The rendered region.
 */
export function IntegrationCardTitle(props: IntegrationCardTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <h3
      class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </h3>
  )
}

/**
 * Supporting description.
 * @param props - Region content and styling.
 * @returns The rendered region.
 */
export function IntegrationCardDescription(props: IntegrationCardDescriptionProps): JSX.Element {
  const cm = getClassMap()
  return (
    <p class={cm.cn(cm.textSize('sm'), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </p>
  )
}

/**
 * Connection status and actions.
 * @param props - Region content and styling.
 * @returns The rendered region.
 */
export function IntegrationCardActions(props: IntegrationCardActionsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.flex({ align: 'center', justify: 'between', gap: 'sm' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}
