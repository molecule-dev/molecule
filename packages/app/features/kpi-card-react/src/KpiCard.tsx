import type { JSX, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Direction of a KPI trend indicator: rising, falling, or unchanged. */
export type KpiTrendDirection = 'up' | 'down' | 'flat'

/**
 * Where (if anywhere) to draw the colored accent bar.
 *
 * The polished flagship apps use a 4px colored bar — sometimes on the
 * left edge (`'left'`), sometimes across the top (`'top'`), and sometimes
 * none at all (`'none'`). Default is `'none'` to preserve back-compat for
 * call sites that don't pass the prop.
 */
export type KpiCardAccentSide = 'left' | 'top' | 'none'

/** Props for {@link KpiCard}. */
export interface KpiCardProps {
  /** Label describing the metric (usually `t('...')`). */
  title: ReactNode
  /** Large primary value — usually a string or formatted number. */
  value: ReactNode
  /** Optional supporting text below the value (e.g. "vs. last week"). */
  subtitle?: ReactNode
  /** Optional leading icon. */
  icon?: ReactNode
  /** Optional trend indicator (use `<KpiCardTrend>` for the default shape). */
  trend?: ReactNode
  /** Optional right-side action (menu, info tooltip). */
  action?: ReactNode
  /**
   * Where to draw the 4px colored accent bar. Default `'none'`.
   * - `'left'` — left edge (border-l-4) — used by blog, helpdesk-ticketing.
   * - `'top'` — top edge (border-t-4) — used by crm, project-management.
   * - `'none'` — no accent — bare card.
   */
  accentSide?: KpiCardAccentSide
  /**
   * ClassMap border colour class for the accent bar, e.g. `cm.borderColor('primary')`
   * or `cm.borderColor('success')`. Defaults to `cm.kpiCardAccentColor`. Ignored when
   * `accentSide === 'none'`.
   */
  accentColor?: string
  /**
   * When `true`, renders the title in 10px-uppercase-tracking-widest style
   * matching the polished pattern. Default `false` keeps the older
   * sentence-case look. Pass `true` for new dashboard call sites.
   */
  upperLabel?: boolean
  /**
   * When `true`, uses `font-extrabold` for the value (matches the polished
   * pattern). Default `false` keeps `font-bold`.
   */
  emphasizeValue?: boolean
  /**
   * When `true`, applies a subtle hover lift (`hover:-translate-y-0.5
   * transition-transform`). Polished dashboards use this. Default `false`.
   */
  hoverLift?: boolean
  /** Extra classes on the outer Card. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Single KPI / metric display card.
 *
 * Layout: `[icon? title  action?] [value] [trend? / subtitle?]`.
 * Apps use this for dashboard metrics, report summaries, and admin
 * overviews.
 *
 * Visual variants follow the polished flagship apps:
 * - blog/helpdesk-ticketing: `accentSide="left"` + `upperLabel` + `emphasizeValue`
 * - crm/project-management: `accentSide="top"` + `upperLabel` + `emphasizeValue` + `hoverLift`
 * - personal-finance/online-store: `accentSide="none"` (default)
 *
 * @param props - Component props (see {@link KpiCardProps}).
 */
export function KpiCard({
  title,
  value,
  subtitle: subtitleProp,
  icon,
  trend: trendProp,
  action,
  accentSide = 'none',
  accentColor,
  upperLabel = false,
  emphasizeValue = false,
  hoverLift = false,
  className,
  dataMolId,
}: KpiCardProps): JSX.Element {
  const subtitle = slot(subtitleProp)
  const trend = slot(trendProp)
  const cm = getClassMap()
  const accent = accentColor ?? cm.kpiCardAccentColor
  const accentClass =
    accentSide === 'left'
      ? cm.cn(cm.kpiCardAccentLeft, accent)
      : accentSide === 'top'
        ? cm.cn(cm.kpiCardAccentTop, accent)
        : ''
  const liftClass = hoverLift ? cm.kpiCardHoverLift : ''
  return (
    <Card className={cm.cn(accentClass, liftClass, className)} data-mol-id={dataMolId}>
      <Box as="div" className={cm.stack(3)}>
        <Box as="div" className={cm.flex({ justify: 'between', align: 'center', gap: 'sm' })}>
          <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
            {icon}
            <Text
              as="span"
              className={cm.cn(
                upperLabel
                  ? cm.cn(cm.textSize('xs'), cm.fontWeight('bold'), cm.kpiCardTitleUppercase)
                  : cm.cn(cm.textSize('sm'), cm.fontWeight('medium')),
              )}
            >
              {title}
            </Text>
          </Box>
          {action}
        </Box>
        <Box
          as="div"
          className={cm.cn(
            cm.textSize('3xl'),
            emphasizeValue ? cm.fontWeight('extrabold') : cm.fontWeight('bold'),
          )}
        >
          {value}
        </Box>
        {(trend || subtitle) && (
          <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
            {trend}
            {subtitle && (
              <Text as="span" className={cm.textSize('sm')}>
                {subtitle}
              </Text>
            )}
          </Box>
        )}
      </Box>
    </Card>
  )
}
