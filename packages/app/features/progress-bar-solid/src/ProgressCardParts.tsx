import type { Component } from 'solid-js'

import { getClassMap } from '@molecule/app-ui'

import type {
  ProgressCardDescriptionProps,
  ProgressCardFooterProps,
  ProgressCardHeaderProps,
  ProgressCardHeadingProps,
  ProgressCardTitleProps,
  ProgressCardValueProps,
} from './types.js'

/** Header row for a progress card's heading group and value display. */
export const ProgressCardHeader: Component<ProgressCardHeaderProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.flex({ justify: 'between', align: 'start', gap: 'sm' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/** Group for the card's leading icon and title/description stack. */
export const ProgressCardHeading: Component<ProgressCardHeadingProps> = (props) => {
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

/** Title heading inside a progress card. */
export const ProgressCardTitle: Component<ProgressCardTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <h3
      id={props.id}
      class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </h3>
  )
}

/** Supporting description below the title inside a progress card. */
export const ProgressCardDescription: Component<ProgressCardDescriptionProps> = (props) => {
  const cm = getClassMap()
  return (
    <p
      id={props.id}
      class={cm.cn(cm.textSize('sm'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </p>
  )
}

/** Value display on the right side of a progress card header. */
export const ProgressCardValue: Component<ProgressCardValueProps> = (props) => {
  const cm = getClassMap()
  return (
    <span
      class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </span>
  )
}

/** Footer row below the progress bar for metadata or actions. */
export const ProgressCardFooter: Component<ProgressCardFooterProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}
