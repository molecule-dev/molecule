/**
 * Types of `@molecule/app-chart-wrapper-angular` — the Angular counterpart of
 * `@molecule/app-chart-wrapper-react`, same props and DOM.
 *
 * @module
 */

import type { TemplateRef } from '@angular/core'

/** Props accepted by {@link ChartCardHeader}. */
export interface ChartCardHeaderProps {
  /** Header content projected as default content. */
  children?: unknown
  /** Extra classes appended to the header container. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ChartCardTitle}. */
export interface ChartCardTitleProps {
  /** Heading content projected as default content. */
  children?: unknown
  /** Extra classes appended to the title heading. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ChartCardDescription}. */
export interface ChartCardDescriptionProps {
  /** Supporting description content projected as default content. */
  children?: unknown
  /** Extra classes appended to the description paragraph. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ChartCardActions}. */
export interface ChartCardActionsProps {
  /** Action controls projected as default content. */
  children?: unknown
  /** Extra classes appended to the actions row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ChartCardSummary}. */
export interface ChartCardSummaryProps {
  /** KPI summary items projected as default content. */
  children?: unknown
  /** Extra classes appended to the summary row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ChartCardBody}. */
export interface ChartCardBodyProps {
  /** Chart content projected as default content. */
  children?: unknown
  /** Minimum chart height so responsive charts do not collapse. Defaults to `240`. */
  minChartHeight?: number
  /** Extra classes appended to the chart body container. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ChartCardFooter}. */
export interface ChartCardFooterProps {
  /** Footer content projected as default content. */
  children?: unknown
  /** Extra classes appended to the footer container. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Props accepted by {@link ChartCard} — the same props
 * `@molecule/app-chart-wrapper-react` accepts. Node props (`title`,
 * `description`, `actions`, `summary`, `footer`, `children`) are projected
 * content in Angular (an input cannot carry an element), so they are typed
 * `unknown`: pass them in the host template, not as values.
 */
export interface ChartCardProps {
  /** Card heading, projected as `[slot=title]` content (or a string input). */
  title?: unknown
  /** Optional supporting description, projected as `[slot=description]` content. */
  description?: unknown
  /** Optional right-aligned actions, projected as `[slot=actions]` content. */
  actions?: unknown
  /** Optional KPI summary row, projected as `[slot=summary]` content. */
  summary?: unknown
  /** Chart content, projected as the element's default content. */
  children?: unknown
  /** Optional footer, projected as `[slot=footer]` content. */
  footer?: unknown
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
  /** Series label: plain text, or projected markup as a template reference. */
  label: string | number | TemplateRef<unknown>
  /** Swatch color (any valid CSS color or ClassMap token string). */
  color: string
  /** Optional value / count display next to the label. */
  value?: string | number | TemplateRef<unknown>
  /** Whether the series is hidden (greyed out). */
  hidden?: boolean
}

/** Props accepted by {@link ChartLegend}. */
export interface ChartLegendProps {
  /** The legend's series. */
  items?: ChartLegendItem[]
  /** Called when an item is toggled. */
  onToggle?: (id: string) => void
  /** Layout direction. Defaults to `'horizontal'`. */
  layout?: 'horizontal' | 'vertical'
  /** Extra classes. */
  className?: string
  /** Optional additional or custom legend items projected as default content. */
  children?: unknown
}
