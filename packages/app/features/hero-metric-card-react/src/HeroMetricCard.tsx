import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import type { ColorVariant } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'

import { HeroMetricTrendChip } from './HeroMetricTrendChip.js'
import type {
  HeroMetricAccent,
  HeroMetricCardAsideProps,
  HeroMetricCardBodyProps,
  HeroMetricCardProps,
  HeroMetricCardSubtitleProps,
  HeroMetricCardTitleProps,
  HeroMetricCardUnitProps,
  HeroMetricCardValueProps,
  HeroMetricSemanticAccent,
} from './types.js'

/**
 * Primary metric column stack for composing a {@link HeroMetricCard}.
 */
export function HeroMetricCardBody({
  children,
  className,
  dataMolId,
}: HeroMetricCardBodyProps): React.ReactElement {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.stack(2), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Uppercase muted title label for composing a {@link HeroMetricCard}.
 */
export function HeroMetricCardTitle({
  children,
  className,
  dataMolId,
}: HeroMetricCardTitleProps): React.ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="span"
      className={cm.cn(
        cm.textSize('xs'),
        cm.fontWeight('bold'),
        cm.uppercase,
        cm.trackingWide,
        cm.textMuted,
        className,
      )}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Large display metric value for composing a {@link HeroMetricCard}.
 */
export function HeroMetricCardValue({
  children,
  className,
  dataMolId,
}: HeroMetricCardValueProps): React.ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="span"
      className={cm.cn(
        cm.textSize('5xl'),
        cm.fontWeight('extrabold'),
        cm.heroMetricCardValue,
        className,
      )}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Muted unit suffix for composing a {@link HeroMetricCard}.
 */
export function HeroMetricCardUnit({
  children,
  className,
  dataMolId,
}: HeroMetricCardUnitProps): React.ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="span"
      className={cm.cn(cm.textSize('lg'), cm.fontWeight('medium'), cm.textMuted, className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Supporting muted subtitle for composing a {@link HeroMetricCard}.
 */
export function HeroMetricCardSubtitle({
  children,
  className,
  dataMolId,
}: HeroMetricCardSubtitleProps): React.ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="span"
      className={cm.cn(cm.textSize('sm'), cm.textMuted, className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Right-side visual region (ring, sparkline, or icon) for composing a {@link HeroMetricCard}.
 */
export function HeroMetricCardAside({
  children,
  className,
  dataMolId,
}: HeroMetricCardAsideProps): React.ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'center', justify: 'center' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Maps a semantic hero accent to a real ClassMap {@link ColorVariant}.
 *
 * The theme exposes no `danger`/`neutral` color token, so those names are
 * translated to the tokens that DO exist (`danger → error`, `neutral →
 * secondary`). The previous implementation emitted
 * `var(--mol-color-danger)` / `var(--mol-color-neutral)`, which resolve to
 * nothing and rendered the accent colorless.
 */
const ACCENT_COLOR_VARIANT: Record<HeroMetricSemanticAccent, ColorVariant> = {
  primary: 'primary',
  success: 'success',
  warning: 'warning',
  danger: 'error',
  info: 'info',
  neutral: 'secondary',
}

/**
 * Resolves the top-edge accent bar's color.
 *
 * Semantic accents route through `cm.progressColor()` — the ClassMap's
 * per-variant color resolver — so the bar picks up a real, theme-aware token
 * (`bg-primary`, `bg-error`, …) that is visibly colored in both light and dark
 * themes. Any other string is treated as a one-off CSS color and applied
 * inline (the documented colored-accent exception).
 *
 * @param cm - The active ClassMap resolver.
 * @param accent - The accent token or raw color string.
 * @returns A ClassMap color class and/or an inline background color.
 */
function resolveAccentBar(
  cm: ReturnType<typeof getClassMap>,
  accent: HeroMetricAccent,
): { className?: string; backgroundColor?: string } {
  const variant = ACCENT_COLOR_VARIANT[accent as HeroMetricSemanticAccent]
  if (variant) {
    return { className: cm.progressColor(variant) }
  }
  return { backgroundColor: accent }
}

/**
 * Top-of-dashboard hero metric card.
 *
 * Replaces the bespoke `*HeroCard` components found across flagship
 * dashboards (CalorieRingCard, TodayHeroCard, MoodHeroCard,
 * SleepScoreHeroCard, PetSnapshotHero, NextAppointmentCard,
 * WorkoutHeroCard, VitalsHeroCard, …) with a single composable
 * primitive.
 *
 * Layout: large value left (with optional unit + trend chip + subtitle),
 * `progressRing` or `icon` slot to the right.
 *
 * Styling routes entirely through `getClassMap()` — including the colored
 * top-edge accent, which is a full-width bar tinted via `cm.progressColor()`.
 * Inline style is used only for the bar's fixed height (and a one-off raw
 * accent color when the caller passes a CSS color string).
 *
 * @param props - Component props.
 * @returns The rendered hero metric card element.
 */
export function HeroMetricCard({
  title,
  value,
  unit: unitProp,
  trend,
  subtitle: subtitleProp,
  progressRing: progressRingProp,
  icon,
  accent,
  onClick,
  loading = false,
  children,
  className,
  dataMolId,
}: HeroMetricCardProps): React.ReactElement {
  const unit = slot(unitProp)
  const subtitle = slot(subtitleProp)
  const progressRing = slot(progressRingProp)
  const hasChildren = slot(children) !== undefined
  const rightSlot = progressRing ?? icon
  const hasLegacy =
    title !== undefined ||
    value !== undefined ||
    unit !== undefined ||
    trend !== undefined ||
    Boolean(subtitle) ||
    Boolean(rightSlot) ||
    Boolean(loading)
  const showLegacy = hasLegacy || !hasChildren
  const { t } = useTranslation()
  const cm = getClassMap()
  const interactive = Boolean(onClick)
  const accentBar = accent ? resolveAccentBar(cm, accent) : undefined

  const loadingLabel = t('hero-metric-card.loading', {}, { defaultValue: 'Loading metric…' })

  return (
    <Card
      className={cm.cn(className)}
      // Padding moves onto the inner wrapper so the accent bar can sit
      // full-bleed against the top edge; `overflow: hidden` clips the bar to
      // the card's rounded corners.
      padding="none"
      style={accentBar ? { overflow: 'hidden' } : undefined}
      interactive={interactive}
      onClick={onClick}
      data-mol-id={dataMolId}
    >
      {accentBar ? (
        <Box
          as="span"
          aria-hidden="true"
          className={cm.cn(accentBar.className)}
          style={{ backgroundColor: accentBar.backgroundColor }}
          webStyle={{ display: 'block', height: '4px' }}
        />
      ) : null}
      <Box as="div" className={cm.cardPadding('md')}>
        <Box
          as="div"
          className={cm.flex({ justify: 'between', align: 'center', gap: 'md' })}
          aria-busy={loading || undefined}
        >
          {showLegacy ? (
            <>
              <Box as="div" className={cm.stack(2)}>
                <Box
                  as="span"
                  className={cm.cn(
                    cm.textSize('xs'),
                    cm.fontWeight('bold'),
                    cm.uppercase,
                    cm.trackingWide,
                    cm.textMuted,
                  )}
                >
                  {title}
                </Box>
                {loading ? (
                  <Text
                    as="span"
                    className={cm.cn(cm.textSize('5xl'), cm.fontWeight('bold'))}
                    role="status"
                    aria-live="polite"
                  >
                    {loadingLabel}
                  </Text>
                ) : (
                  <Box as="div" className={cm.flex({ align: 'baseline', gap: 'xs' })}>
                    <Box
                      as="span"
                      className={cm.cn(
                        cm.textSize('5xl'),
                        cm.fontWeight('extrabold'),
                        cm.heroMetricCardValue,
                      )}
                    >
                      {value}
                    </Box>
                    {unit !== undefined && unit !== null ? (
                      <Box
                        as="span"
                        className={cm.cn(cm.textSize('lg'), cm.fontWeight('medium'), cm.textMuted)}
                      >
                        {unit}
                      </Box>
                    ) : null}
                  </Box>
                )}
                {!loading && trend ? <HeroMetricTrendChip trend={trend} /> : null}
                {!loading && subtitle ? (
                  <Box as="span" className={cm.cn(cm.textSize('sm'), cm.textMuted)}>
                    {subtitle}
                  </Box>
                ) : null}
              </Box>
              {rightSlot ? (
                <Box as="div" className={cm.flex({ align: 'center', justify: 'center' })}>
                  {rightSlot}
                </Box>
              ) : null}
            </>
          ) : null}
          {children}
        </Box>
      </Box>
    </Card>
  )
}
