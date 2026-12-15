/**
 * Types of `@molecule/app-comparison-row-angular` — the Angular counterpart
 * of `@molecule/app-comparison-row-react`, same props and DOM.
 *
 * @module
 */

import type { TemplateRef } from '@angular/core'

import type { ColorVariant } from '@molecule/app-ui'

/**
 * Props accepted by {@link ComparisonRow} — the same props
 * `@molecule/app-comparison-row-react` accepts. Node-valued props are
 * projected in Angular (an input cannot carry a node), so they are typed
 * `unknown`: pass a string or number value through the input, and element
 * content in the host template as `[slot=<name>]` content.
 */
export interface ComparisonRowProps {
  /** Label for the metric (e.g. "Revenue"). */
  label?: unknown
  /** Current period value (formatted). */
  current?: unknown
  /** Previous period value (formatted). */
  previous?: unknown
  /** Numeric delta% — drives direction + color when present. */
  deltaPct?: number
  /** Custom delta formatter: a template receiving the delta as `$implicit` / `a0`. */
  formatDelta?: TemplateRef<unknown> | null
  /** Optional sub-text ("vs. last week"). */
  periodLabel?: unknown
  /** Composable child content projected inside the comparison row. */
  children?: unknown
  /** Extra classes. */
  className?: string
}

/** Props accepted by {@link ComparisonRowHeader}. */
export interface ComparisonRowHeaderProps {
  /** Header stack contents (e.g. label and period sub-label). */
  children?: unknown
  /** Extra classes on the header stack. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by {@link ComparisonRowLabel}. */
export interface ComparisonRowLabelProps {
  /** Metric label content. */
  children?: unknown
  /** Extra classes on the label. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by {@link ComparisonRowPeriod}. */
export interface ComparisonRowPeriodProps {
  /** Period sub-label content (e.g. "vs. last month"). */
  children?: unknown
  /** Extra classes on the period label. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by {@link ComparisonRowValues}. */
export interface ComparisonRowValuesProps {
  /** Value row contents (current value, previous value, delta). */
  children?: unknown
  /** Extra classes on the values container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by {@link ComparisonRowValue}. */
export interface ComparisonRowValueProps {
  /** Current period value content. */
  children?: unknown
  /** Extra classes on the value text. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by {@link ComparisonRowPrevious}. */
export interface ComparisonRowPreviousProps {
  /** Previous period value content. */
  children?: unknown
  /** Extra classes on the previous value. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by {@link ComparisonRowDelta}. */
export interface ComparisonRowDeltaProps {
  /** Delta display content. */
  children?: unknown
  /** Optional semantic color tone (`success`, `error`, `secondary`, etc.). */
  tone?: ColorVariant
  /** Extra classes on the delta chip. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}
