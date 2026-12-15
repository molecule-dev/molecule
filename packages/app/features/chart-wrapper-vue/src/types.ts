/**
 * Types for the Vue chart wrapper — `@molecule/app-chart-wrapper-react`'s prop
 * shapes with Vue's node type.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

/** Props accepted by {@link ChartCardHeader}. */
export interface ChartCardHeaderProps {
  /** Header content (e.g. title, description, and actions). */
  children?: VNodeChild
  /** Extra classes appended to the header container. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ChartCardTitle}. */
export interface ChartCardTitleProps {
  /** Heading content. */
  children?: VNodeChild
  /** Extra classes appended to the title heading. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ChartCardDescription}. */
export interface ChartCardDescriptionProps {
  /** Supporting description content. */
  children?: VNodeChild
  /** Extra classes appended to the description paragraph. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ChartCardActions}. */
export interface ChartCardActionsProps {
  /** Action controls (range selector, export menu, filter). */
  children?: VNodeChild
  /** Extra classes appended to the actions row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ChartCardSummary}. */
export interface ChartCardSummaryProps {
  /** KPI summary items rendered between header and chart body. */
  children?: VNodeChild
  /** Extra classes appended to the summary row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ChartCardBody}. */
export interface ChartCardBodyProps {
  /** Chart content rendered inside the body container. */
  children?: VNodeChild
  /** Minimum chart height so responsive charts do not collapse. Defaults to `240`. */
  minChartHeight?: number
  /** Extra classes appended to the chart body container. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ChartCardFooter}. */
export interface ChartCardFooterProps {
  /** Footer content (legend, source attribution). */
  children?: VNodeChild
  /** Extra classes appended to the footer container. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link ChartCard} component. */
export interface ChartCardProps {
  /**
   * Card heading (a node, also accepted as the same-named slot). Omit when
   * composing freely with `children` and compound sub-components.
   */
  title?: VNodeChild
  /** Optional supporting description (a node, or its same-named slot). */
  description?: VNodeChild
  /** Optional right-aligned actions (range selector, export menu, filter), a node or its slot. */
  actions?: VNodeChild
  /** Optional KPI summary row shown between header and chart, a node or its slot. */
  summary?: VNodeChild
  /** Chart content — the DEFAULT slot. */
  children?: VNodeChild
  /** Optional footer below the chart (legend, source attribution), a node or its slot. */
  footer?: VNodeChild
  /** Set a minimum chart height so responsive charts don't collapse. Defaults to `240`. */
  minChartHeight?: number
  /** Extra classes on the Card. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Describes a single series entry rendered in the chart legend. */
export interface ChartLegendItem {
  /** Series id — the value `onToggle` receives. */
  id: string
  /** Series label (a node). */
  label: VNodeChild
  /** Swatch color (any valid CSS color or ClassMap token string). */
  color: string
  /** Optional value / count display next to the label (a node). */
  value?: VNodeChild
  /** Whether the series is hidden (greyed out). */
  hidden?: boolean
}

/** Props accepted by the {@link ChartLegend} component. */
export interface ChartLegendProps {
  /** The legend's series. */
  items?: ChartLegendItem[]
  /** Called when an item is toggled. */
  onToggle?: (id: string) => void
  /** Layout direction. Defaults to `'horizontal'`. */
  layout?: 'horizontal' | 'vertical'
  /** Extra classes. */
  className?: string
  /** Optional additional or custom legend items rendered inside the legend container. */
  children?: VNodeChild
}
