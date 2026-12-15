/**
 * Types for the Svelte period-over-period stat comparison row.
 *
 * @module
 */

import type { Snippet } from 'svelte'

import type { ColorVariant } from '@molecule/app-ui'

/** Props accepted by the {@link ComparisonRow} component. */
export interface ComparisonRowProps {
  /** Label for the metric (e.g. "Revenue"). */
  label?: Snippet | string
  /** Current period value (formatted). */
  current?: Snippet | string
  /** Previous period value (formatted). */
  previous?: Snippet | string
  /** Numeric delta% — drives direction + color when present. */
  deltaPct?: number
  /** Custom delta formatter. */
  formatDelta?: Snippet<[number]>
  /** Optional sub-text ("vs. last week"). */
  periodLabel?: Snippet | string
  /** Composable child content rendered inside the comparison row. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
}

/** Props accepted by the {@link ComparisonRowHeader} component. */
export interface ComparisonRowHeaderProps {
  /** Header stack contents (e.g. label and period sub-label). */
  children?: Snippet | string
  /** Extra classes on the header stack. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link ComparisonRowLabel} component. */
export interface ComparisonRowLabelProps {
  /** Metric label content. */
  children?: Snippet | string
  /** Extra classes on the label. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link ComparisonRowPeriod} component. */
export interface ComparisonRowPeriodProps {
  /** Period sub-label content (e.g. "vs. last month"). */
  children?: Snippet | string
  /** Extra classes on the period label. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link ComparisonRowValues} component. */
export interface ComparisonRowValuesProps {
  /** Value row contents (current value, previous value, delta). */
  children?: Snippet | string
  /** Extra classes on the values container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link ComparisonRowValue} component. */
export interface ComparisonRowValueProps {
  /** Current period value content. */
  children?: Snippet | string
  /** Extra classes on the value text. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link ComparisonRowPrevious} component. */
export interface ComparisonRowPreviousProps {
  /** Previous period value content. */
  children?: Snippet | string
  /** Extra classes on the previous value. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link ComparisonRowDelta} component. */
export interface ComparisonRowDeltaProps {
  /** Delta display content. */
  children?: Snippet | string
  /** Optional semantic color tone (`success`, `error`, `secondary`, etc.). */
  tone?: ColorVariant
  /** Extra classes on the delta chip. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}
