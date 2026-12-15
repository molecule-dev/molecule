import type { JSX, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link ChartCardHeader}. */
export interface ChartCardHeaderProps {
  /** Header content (e.g. title, description, and actions). */
  children?: ReactNode
  /** Extra classes appended to the header container. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Composable header row inside a {@link ChartCard}.
 *
 * @param props - Component props (see {@link ChartCardHeaderProps}).
 * @returns The rendered header element.
 */
export function ChartCardHeader({
  children,
  className,
  dataMolId,
}: ChartCardHeaderProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="header"
      className={cm.cn(cm.flex({ justify: 'between', align: 'start', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/** Props for {@link ChartCardTitle}. */
export interface ChartCardTitleProps {
  /** Heading content. */
  children?: ReactNode
  /** Extra classes appended to the title heading. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Composable title heading inside a {@link ChartCard}.
 *
 * @param props - Component props (see {@link ChartCardTitleProps}).
 * @returns The rendered heading element.
 */
export function ChartCardTitle({
  children,
  className,
  dataMolId,
}: ChartCardTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h3"
      className={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/** Props for {@link ChartCardDescription}. */
export interface ChartCardDescriptionProps {
  /** Supporting description content. */
  children?: ReactNode
  /** Extra classes appended to the description paragraph. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Composable supporting description inside a {@link ChartCard}.
 *
 * @param props - Component props (see {@link ChartCardDescriptionProps}).
 * @returns The rendered description paragraph.
 */
export function ChartCardDescription({
  children,
  className,
  dataMolId,
}: ChartCardDescriptionProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text as="p" className={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
      {children}
    </Text>
  )
}

/** Props for {@link ChartCardActions}. */
export interface ChartCardActionsProps {
  /** Action controls (range selector, export menu, filter). */
  children?: ReactNode
  /** Extra classes appended to the actions row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Composable right-aligned actions container inside a {@link ChartCardHeader}.
 *
 * @param props - Component props (see {@link ChartCardActionsProps}).
 * @returns The rendered actions row.
 */
export function ChartCardActions({
  children,
  className,
  dataMolId,
}: ChartCardActionsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/** Props for {@link ChartCardSummary}. */
export interface ChartCardSummaryProps {
  /** KPI summary items rendered between header and chart body. */
  children?: ReactNode
  /** Extra classes appended to the summary row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Composable KPI summary strip inside a {@link ChartCard}.
 *
 * @param props - Component props (see {@link ChartCardSummaryProps}).
 * @returns The rendered summary row.
 */
export function ChartCardSummary({
  children,
  className,
  dataMolId,
}: ChartCardSummaryProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'center', gap: 'md', wrap: 'wrap' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/** Props for {@link ChartCardBody}. */
export interface ChartCardBodyProps {
  /** Chart content rendered inside the body container. */
  children?: ReactNode
  /** Minimum chart height so responsive charts do not collapse. Defaults to `240`. */
  minChartHeight?: number
  /** Extra classes appended to the chart body container. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Composable chart plot container inside a {@link ChartCard}, preserving a minimum height.
 *
 * @param props - Component props (see {@link ChartCardBodyProps}).
 * @returns The rendered body container.
 */
export function ChartCardBody({
  children,
  minChartHeight = 240,
  className,
  dataMolId,
}: ChartCardBodyProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={className ? cm.cn(className) : undefined}
      style={{ minHeight: minChartHeight }}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/** Props for {@link ChartCardFooter}. */
export interface ChartCardFooterProps {
  /** Footer content (legend, source attribution). */
  children?: ReactNode
  /** Extra classes appended to the footer container. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Composable footer container inside a {@link ChartCard}.
 *
 * @param props - Component props (see {@link ChartCardFooterProps}).
 * @returns The rendered footer container.
 */
export function ChartCardFooter({
  children,
  className,
  dataMolId,
}: ChartCardFooterProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={className ? cm.cn(className) : undefined} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/** Props for {@link ChartCard}. */
export interface ChartCardProps {
  /** Card heading. Omit when composing freely with `children` and compound sub-components. */
  title?: ReactNode
  /** Optional supporting description. */
  description?: ReactNode
  /** Optional right-aligned actions (range selector, export menu, filter). */
  actions?: ReactNode
  /** Optional KPI summary row shown between header and chart (e.g. "Total: 12,345 +12%"). */
  summary?: ReactNode
  /** Chart content — any rendering driven by `@molecule/app-charts`, or composed sub-components. */
  children?: ReactNode
  /** Optional footer below the chart (legend, source attribution). */
  footer?: ReactNode
  /** Set a minimum chart height so responsive charts don't collapse. */
  minChartHeight?: number
  /** Extra classes on the Card. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Uniform chrome around an `@molecule/app-charts` rendering — header +
 * actions + optional summary strip + chart body + optional footer.
 *
 * The chart library itself comes from the `@molecule/app-charts` bond;
 * this package only provides the surrounding container.
 * @param props - Component props (see {@link ChartCardProps}).
 */
export function ChartCard({
  title: titleProp,
  description: descriptionProp,
  actions: actionsProp,
  summary: summaryProp,
  children,
  footer: footerProp,
  minChartHeight,
  className,
  dataMolId,
}: ChartCardProps): JSX.Element {
  const title = slot(titleProp)
  const description = slot(descriptionProp)
  const actions = slot(actionsProp)
  const summary = slot(summaryProp)
  const footer = slot(footerProp)
  const hasHeader = Boolean(title) || Boolean(description) || Boolean(actions)
  const hasLegacyChrome =
    hasHeader || Boolean(summary) || Boolean(footer) || minChartHeight !== undefined
  const cm = getClassMap()
  return (
    <Card className={className} data-mol-id={dataMolId}>
      <Box as="div" className={cm.stack(4)}>
        {hasHeader && (
          <Box as="header" className={cm.flex({ justify: 'between', align: 'start', gap: 'sm' })}>
            <Box as="div" className={cm.stack(1 as const)}>
              {title && (
                <Text as="h3" className={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'))}>
                  {title}
                </Text>
              )}
              {description && (
                <Text as="p" className={cm.textSize('sm')}>
                  {description}
                </Text>
              )}
            </Box>
            {actions && (
              <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
                {actions}
              </Box>
            )}
          </Box>
        )}
        {summary && (
          <Box as="div" className={cm.flex({ align: 'center', gap: 'md', wrap: 'wrap' })}>
            {summary}
          </Box>
        )}
        {hasLegacyChrome ? (
          <Box as="div" style={{ minHeight: minChartHeight ?? 240 }}>
            {children}
          </Box>
        ) : (
          children
        )}
        {footer && <Box as="div">{footer}</Box>}
      </Box>
    </Card>
  )
}
