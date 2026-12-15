/**
 * Composable sub-components for {@link ComparisonRow}: header stack, label,
 * period sub-label, values row, current value, previous value, and delta chip.
 *
 * @module
 */

import type { JSX, ReactNode } from 'react'

import type { ColorVariant } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link ComparisonRowHeader}. */
export interface ComparisonRowHeaderProps {
  /** Header stack contents (e.g. label and period sub-label). */
  children?: ReactNode
  /** Extra classes on the header stack. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Left-side label/period stack for {@link ComparisonRow}. */
export function ComparisonRowHeader({
  children,
  className,
  dataMolId,
}: ComparisonRowHeaderProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" data-mol-id={dataMolId} className={cm.cn(cm.stack(0 as const), className)}>
      {children}
    </Box>
  )
}

/** Props for {@link ComparisonRowLabel}. */
export interface ComparisonRowLabelProps {
  /** Metric label content. */
  children?: ReactNode
  /** Extra classes on the label. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Metric label for {@link ComparisonRow}. */
export function ComparisonRowLabel({
  children,
  className,
  dataMolId,
}: ComparisonRowLabelProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="span"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), className)}
    >
      {children}
    </Text>
  )
}

/** Props for {@link ComparisonRowPeriod}. */
export interface ComparisonRowPeriodProps {
  /** Period sub-label content (e.g. "vs. last month"). */
  children?: ReactNode
  /** Extra classes on the period label. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Supporting period label for {@link ComparisonRow}. */
export function ComparisonRowPeriod({
  children,
  className,
  dataMolId,
}: ComparisonRowPeriodProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text as="span" data-mol-id={dataMolId} className={cm.cn(cm.textSize('xs'), className)}>
      {children}
    </Text>
  )
}

/** Props for {@link ComparisonRowValues}. */
export interface ComparisonRowValuesProps {
  /** Value row contents (current value, previous value, delta). */
  children?: ReactNode
  /** Extra classes on the values container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Right-side baseline-aligned values row for {@link ComparisonRow}. */
export function ComparisonRowValues({
  children,
  className,
  dataMolId,
}: ComparisonRowValuesProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(cm.flex({ align: 'baseline', gap: 'sm' }), className)}
    >
      {children}
    </Box>
  )
}

/** Props for {@link ComparisonRowValue}. */
export interface ComparisonRowValueProps {
  /** Current period value content. */
  children?: ReactNode
  /** Extra classes on the value text. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Primary current-period value for {@link ComparisonRow}. */
export function ComparisonRowValue({
  children,
  className,
  dataMolId,
}: ComparisonRowValueProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="span"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'), className)}
    >
      {children}
    </Text>
  )
}

/** Props for {@link ComparisonRowPrevious}. */
export interface ComparisonRowPreviousProps {
  /** Previous period value content. */
  children?: ReactNode
  /** Extra classes on the previous value. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Muted, struck-through previous-period value for {@link ComparisonRow}. */
export function ComparisonRowPrevious({
  children,
  className,
  dataMolId,
}: ComparisonRowPreviousProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="span"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('xs'), className)}
      style={{ opacity: 0.6 }}
      webStyle={{ textDecoration: 'line-through' }}
    >
      {children}
    </Text>
  )
}

/** Props for {@link ComparisonRowDelta}. */
export interface ComparisonRowDeltaProps {
  /** Delta display content. */
  children?: ReactNode
  /** Optional semantic color tone (`success`, `error`, `secondary`, etc.). */
  tone?: ColorVariant
  /** Extra classes on the delta chip. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Delta indicator chip for {@link ComparisonRow}. */
export function ComparisonRowDelta({
  children,
  tone,
  className,
  dataMolId,
}: ComparisonRowDeltaProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="span"
      data-mol-id={dataMolId}
      className={cm.cn(
        cm.textSize('xs'),
        cm.fontWeight('semibold'),
        tone ? cm.textTone(tone) : undefined,
        className,
      )}
    >
      {children}
    </Text>
  )
}
