/**
 * Types for the Solid period-over-period stat comparison row.
 *
 * @module
 */

import type { JSX } from 'solid-js'

import type { ColorVariant } from '@molecule/app-ui'

/** Props accepted by the {@link ComparisonRow} component. */
export interface ComparisonRowProps {
  /** Label for the metric (e.g. "Revenue"). */
  label?: JSX.Element
  /** Current period value (formatted). */
  current?: JSX.Element
  /** Previous period value (formatted). */
  previous?: JSX.Element
  /** Numeric delta% — drives direction + color when present. */
  deltaPct?: number
  /** Custom delta formatter. */
  formatDelta?: (deltaPct: number) => JSX.Element
  /** Optional sub-text ("vs. last week"). */
  periodLabel?: JSX.Element
  /** Composable child content rendered inside the comparison row. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
}

/** Props accepted by the {@link ComparisonRowHeader} component. */
export interface ComparisonRowHeaderProps {
  /** Header stack contents (e.g. label and period sub-label). */
  children?: JSX.Element
  /** Extra classes on the header stack. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link ComparisonRowLabel} component. */
export interface ComparisonRowLabelProps {
  /** Metric label content. */
  children?: JSX.Element
  /** Extra classes on the label. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link ComparisonRowPeriod} component. */
export interface ComparisonRowPeriodProps {
  /** Period sub-label content (e.g. "vs. last month"). */
  children?: JSX.Element
  /** Extra classes on the period label. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link ComparisonRowValues} component. */
export interface ComparisonRowValuesProps {
  /** Value row contents (current value, previous value, delta). */
  children?: JSX.Element
  /** Extra classes on the values container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link ComparisonRowValue} component. */
export interface ComparisonRowValueProps {
  /** Current period value content. */
  children?: JSX.Element
  /** Extra classes on the value text. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link ComparisonRowPrevious} component. */
export interface ComparisonRowPreviousProps {
  /** Previous period value content. */
  children?: JSX.Element
  /** Extra classes on the previous value. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link ComparisonRowDelta} component. */
export interface ComparisonRowDeltaProps {
  /** Delta display content. */
  children?: JSX.Element
  /** Optional semantic color tone (`success`, `error`, `secondary`, etc.). */
  tone?: ColorVariant
  /** Extra classes on the delta chip. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}
