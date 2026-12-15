import type { JSX } from 'solid-js'

/** Props accepted by {@link ChartCardHeader}. */
export interface ChartCardHeaderProps {
  /** Header content (e.g. title, description, and actions). */
  children?: JSX.Element
  /** Extra classes appended to the header container. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ChartCardTitle}. */
export interface ChartCardTitleProps {
  /** Heading content. */
  children?: JSX.Element
  /** Extra classes appended to the title heading. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ChartCardDescription}. */
export interface ChartCardDescriptionProps {
  /** Supporting description content. */
  children?: JSX.Element
  /** Extra classes appended to the description paragraph. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ChartCardActions}. */
export interface ChartCardActionsProps {
  /** Action controls (range selector, export menu, filter). */
  children?: JSX.Element
  /** Extra classes appended to the actions row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ChartCardSummary}. */
export interface ChartCardSummaryProps {
  /** KPI summary items rendered between header and chart body. */
  children?: JSX.Element
  /** Extra classes appended to the summary row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ChartCardBody}. */
export interface ChartCardBodyProps {
  /** Chart content rendered inside the body container. */
  children?: JSX.Element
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
  children?: JSX.Element
  /** Extra classes appended to the footer container. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link ChartCard} component. */
export interface ChartCardProps {
  /** Card heading. Omit when composing freely with `children` and compound sub-components. */
  title?: JSX.Element
  /** Optional supporting description. */
  description?: JSX.Element
  /** Optional right-aligned actions (range selector, export menu, filter). */
  actions?: JSX.Element
  /** Optional KPI summary row shown between header and chart (e.g. "Total: 12,345 +12%"). */
  summary?: JSX.Element
  /** Chart content — any rendering driven by `@molecule/app-charts`, or composed sub-components. */
  children?: JSX.Element
  /** Optional footer below the chart (legend, source attribution). */
  footer?: JSX.Element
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
  /** Series label. */
  label: JSX.Element
  /** Swatch color (any valid CSS color or ClassMap token string). */
  color: string
  /** Optional value / count display next to the label. */
  value?: JSX.Element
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
  children?: JSX.Element
}
