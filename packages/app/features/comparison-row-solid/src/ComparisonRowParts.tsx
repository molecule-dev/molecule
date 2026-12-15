/**
 * Solid composable sub-components for {@link ComparisonRow}: header stack,
 * label, period sub-label, values row, current value, previous value, and
 * delta chip.
 *
 * @module
 */

import type { Component } from 'solid-js'

import { getClassMap } from '@molecule/app-ui'

import type {
  ComparisonRowDeltaProps,
  ComparisonRowHeaderProps,
  ComparisonRowLabelProps,
  ComparisonRowPeriodProps,
  ComparisonRowPreviousProps,
  ComparisonRowValueProps,
  ComparisonRowValuesProps,
} from './types.js'

/**
 * Left-side label/period stack for {@link ComparisonRow}.
 *
 * @param props - Component props (see {@link ComparisonRowHeaderProps}).
 * @returns The rendered header stack.
 */
export const ComparisonRowHeader: Component<ComparisonRowHeaderProps> = (props) => {
  const cm = getClassMap()
  return (
    <div data-mol-id={props.dataMolId} class={cm.cn(cm.stack(0), props.className)}>
      {props.children}
    </div>
  )
}

/**
 * Metric label for {@link ComparisonRow}.
 *
 * @param props - Component props (see {@link ComparisonRowLabelProps}).
 * @returns The rendered label.
 */
export const ComparisonRowLabel: Component<ComparisonRowLabelProps> = (props) => {
  const cm = getClassMap()
  return (
    <span
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), props.className)}
    >
      {props.children}
    </span>
  )
}

/**
 * Supporting period label for {@link ComparisonRow}.
 *
 * @param props - Component props (see {@link ComparisonRowPeriodProps}).
 * @returns The rendered period label.
 */
export const ComparisonRowPeriod: Component<ComparisonRowPeriodProps> = (props) => {
  const cm = getClassMap()
  return (
    <span data-mol-id={props.dataMolId} class={cm.cn(cm.textSize('xs'), props.className)}>
      {props.children}
    </span>
  )
}

/**
 * Right-side baseline-aligned values row for {@link ComparisonRow}.
 *
 * @param props - Component props (see {@link ComparisonRowValuesProps}).
 * @returns The rendered values container.
 */
export const ComparisonRowValues: Component<ComparisonRowValuesProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.flex({ align: 'baseline', gap: 'sm' }), props.className)}
    >
      {props.children}
    </div>
  )
}

/**
 * Primary current-period value for {@link ComparisonRow}.
 *
 * @param props - Component props (see {@link ComparisonRowValueProps}).
 * @returns The rendered current value.
 */
export const ComparisonRowValue: Component<ComparisonRowValueProps> = (props) => {
  const cm = getClassMap()
  return (
    <span
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'), props.className)}
    >
      {props.children}
    </span>
  )
}

/**
 * Muted, struck-through previous-period value for {@link ComparisonRow}.
 *
 * @param props - Component props (see {@link ComparisonRowPreviousProps}).
 * @returns The rendered previous value.
 */
export const ComparisonRowPrevious: Component<ComparisonRowPreviousProps> = (props) => {
  const cm = getClassMap()
  return (
    <span
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('xs'), props.className)}
      style={{ 'text-decoration': 'line-through', opacity: 0.6 }}
    >
      {props.children}
    </span>
  )
}

/**
 * Delta indicator chip for {@link ComparisonRow}.
 *
 * @param props - Component props (see {@link ComparisonRowDeltaProps}).
 * @returns The rendered delta chip.
 */
export const ComparisonRowDelta: Component<ComparisonRowDeltaProps> = (props) => {
  const cm = getClassMap()
  return (
    <span
      data-mol-id={props.dataMolId}
      class={cm.cn(
        cm.textSize('xs'),
        cm.fontWeight('semibold'),
        props.tone ? cm.textTone(props.tone) : undefined,
        props.className,
      )}
    >
      {props.children}
    </span>
  )
}
