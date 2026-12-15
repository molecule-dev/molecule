/**
 * Solid composable sub-components for {@link CollapsibleSection}: header row,
 * title heading, actions container, and body container.
 *
 * @module
 */

import type { Component } from 'solid-js'

import { getClassMap } from '@molecule/app-ui'

import type {
  CollapsibleSectionActionsProps,
  CollapsibleSectionBodyProps,
  CollapsibleSectionHeaderProps,
  CollapsibleSectionTitleProps,
} from './types.js'

/**
 * Header row container for {@link CollapsibleSection}.
 *
 * @param props - Component props (see {@link CollapsibleSectionHeaderProps}).
 * @returns The rendered header row.
 */
export const CollapsibleSectionHeader: Component<CollapsibleSectionHeaderProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(
        cm.flex({ align: 'center', justify: 'between', gap: 'sm' }),
        cm.w('full'),
        cm.textSize('sm'),
        cm.fontWeight('semibold'),
        props.className,
      )}
    >
      {props.children}
    </div>
  )
}

/**
 * Section title heading for {@link CollapsibleSection}.
 *
 * @param props - Component props (see {@link CollapsibleSectionTitleProps}).
 * @returns The rendered title heading.
 */
export const CollapsibleSectionTitle: Component<CollapsibleSectionTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <h3
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), props.className)}
    >
      {props.children}
    </h3>
  )
}

/**
 * Right-side actions container for {@link CollapsibleSection}.
 *
 * @param props - Component props (see {@link CollapsibleSectionActionsProps}).
 * @returns The rendered actions container.
 */
export const CollapsibleSectionActions: Component<CollapsibleSectionActionsProps> = (props) => {
  const cm = getClassMap()
  return (
    <div data-mol-id={props.dataMolId} class={cm.cn(cm.shrink0, props.className)}>
      {props.children}
    </div>
  )
}

/**
 * Body container for {@link CollapsibleSection}.
 *
 * @param props - Component props (see {@link CollapsibleSectionBodyProps}).
 * @returns The rendered body container.
 */
export const CollapsibleSectionBody: Component<CollapsibleSectionBodyProps> = (props) => {
  const cm = getClassMap()
  return (
    <div data-mol-id={props.dataMolId} class={cm.cn(props.className) || undefined}>
      {props.children}
    </div>
  )
}
