/**
 * Types of `@molecule/app-kpi-card-vue` — the Vue counterpart of
 * `@molecule/app-kpi-card-react`, with the same prop names and values.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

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
  /** Card content for a custom layout, or extra content after the metric. */
  children?: VNodeChild
  /** Label describing the metric (usually `t('...')`). */
  title?: VNodeChild
  /** Large primary value — usually a string or formatted number. */
  value?: VNodeChild
  /** Optional supporting text below the value (e.g. "vs. last week"). */
  subtitle?: VNodeChild
  /** Optional leading icon. */
  icon?: VNodeChild
  /** Optional trend indicator (use `<KpiCardTrend>` for the default shape). */
  trend?: VNodeChild
  /** Optional right-side action (menu, info tooltip). */
  action?: VNodeChild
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
   * When `true`, applies a subtle hover lift. Polished dashboards use this.
   * Default `false`.
   */
  hoverLift?: boolean
  /** Extra classes on the outer Card. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link KpiCardGrid}. */
export interface KpiCardGridProps {
  /** KPI cards — the default slot. */
  children?: VNodeChild
  /** Column count at the md+ breakpoint. 2–6. Defaults to 4. */
  columns?: 2 | 3 | 4 | 5 | 6
  /** Gap between cards. */
  gap?: 'xs' | 'sm' | 'md' | 'lg'
  /** Extra classes. */
  className?: string
}

/** Props for {@link KpiCardTrend}. */
export interface KpiCardTrendProps {
  /** Numeric delta to display (e.g. 12.3 for +12.3%). Sign drives direction when `direction` omitted. */
  delta: number
  /**
   * Explicit direction override. When omitted, derived from the sign of `delta`
   * (0 = flat, >0 = up, <0 = down).
   */
  direction?: KpiTrendDirection
  /** Suffix appended to the delta. Defaults to `'%'`. */
  suffix?: string
  /** Extra classes. */
  className?: string
  /** Content after the arrow and delta. */
  children?: VNodeChild
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

interface KpiCardRegionProps {
  /** Content of the region. */
  children?: VNodeChild
  /** Extra classes on the region. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link KpiCardHeader}. */
export type KpiCardHeaderProps = KpiCardRegionProps
/** Props for {@link KpiCardHeading}. */
export type KpiCardHeadingProps = KpiCardRegionProps
/** Props for {@link KpiCardIcon}. */
export type KpiCardIconProps = KpiCardRegionProps
/** Props for {@link KpiCardActions}. */
export type KpiCardActionsProps = KpiCardRegionProps
/** Props for {@link KpiCardFooter}. */
export type KpiCardFooterProps = KpiCardRegionProps
/** Props for {@link KpiCardSubtitle}. */
export type KpiCardSubtitleProps = KpiCardRegionProps

/** Props for {@link KpiCardTitle}. */
export interface KpiCardTitleProps extends KpiCardRegionProps {
  /** Use the compact uppercase label style. */
  upperLabel?: boolean
}

/** Props for {@link KpiCardValue}. */
export interface KpiCardValueProps extends KpiCardRegionProps {
  /** Render the primary value in extrabold weight. */
  emphasizeValue?: boolean
}
