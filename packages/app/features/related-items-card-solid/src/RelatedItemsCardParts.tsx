import type { Component } from 'solid-js'

import { getClassMap } from '@molecule/app-ui'

import type {
  RelatedItemsCardActionsProps,
  RelatedItemsCardEmptyProps,
  RelatedItemsCardHeaderProps,
  RelatedItemsCardHeadingProps,
  RelatedItemsCardItemProps,
  RelatedItemsCardListProps,
  RelatedItemsCardTitleProps,
} from './types.js'

/** Header row for a related items card's heading group and actions. */
export const RelatedItemsCardHeader: Component<RelatedItemsCardHeaderProps> = (props) => {
  const cm = getClassMap()
  return (
    <header
      class={cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </header>
  )
}

/** Group for the card's leading icon and title. */
export const RelatedItemsCardHeading: Component<RelatedItemsCardHeadingProps> = (props) => {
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

/** Title heading inside a related items card. */
export const RelatedItemsCardTitle: Component<RelatedItemsCardTitleProps> = (props) => {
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

/** Right-aligned group for header actions and links. */
export const RelatedItemsCardActions: Component<RelatedItemsCardActionsProps> = (props) => {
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

/** Stacked list container for related items. */
export const RelatedItemsCardList: Component<RelatedItemsCardListProps> = (props) => {
  const cm = getClassMap()
  return (
    <ul class={cm.cn(cm.stack(2), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </ul>
  )
}

/** Single item row inside a {@link RelatedItemsCardList}. */
export const RelatedItemsCardItem: Component<RelatedItemsCardItemProps> = (props) => {
  const cm = getClassMap()
  return (
    <li class={cm.cn(props.className) || undefined} data-mol-id={props.dataMolId}>
      {props.children}
    </li>
  )
}

/** Empty state container inside a related items card. */
export const RelatedItemsCardEmpty: Component<RelatedItemsCardEmptyProps> = (props) => {
  const cm = getClassMap()
  return (
    <div class={cm.cn(cm.textSize('sm'), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </div>
  )
}
