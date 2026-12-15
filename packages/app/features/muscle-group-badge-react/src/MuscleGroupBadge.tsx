import type { JSX } from 'react'

import type { TranslateFunction } from '@molecule/app-i18n'
import { useTranslation } from '@molecule/app-react'
import { type CSSProperties, getClassMap } from '@molecule/app-ui'
import { Box, Circle, G, Path, Rect, Svg, Text } from '@molecule/app-ui-react/elements'

import type { MuscleGroup, MuscleGroupBadgeProps } from './types.js'

/**
 * Hex accent color per group — the group's own category palette (data), not a
 * theme tone; overridable via `accentColor`.
 */
const ACCENT: Record<MuscleGroup, string> = {
  chest: '#ef4444',
  back: '#3b82f6',
  shoulders: '#8b5cf6',
  biceps: '#ec4899',
  triceps: '#f97316',
  forearms: '#f59e0b',
  core: '#10b981',
  glutes: '#a855f7',
  quads: '#14b8a6',
  hamstrings: '#06b6d4',
  calves: '#84cc16',
  fullBody: '#6366f1',
}

const SIZE_PX: Record<NonNullable<MuscleGroupBadgeProps['size']>, number> = {
  sm: 32,
  md: 48,
  lg: 72,
}

/**
 * Default English label for a muscle group — the same string each group's
 * literal `t()` default surfaces. Exposed for tests and downstream consumers
 * that need to label buttons / menus / search filters by group.
 *
 * @param group - The muscle group.
 * @returns A short, capitalized English label.
 */
export function defaultLabelFor(group: MuscleGroup): string {
  switch (group) {
    case 'chest':
      return 'Chest'
    case 'back':
      return 'Back'
    case 'shoulders':
      return 'Shoulders'
    case 'biceps':
      return 'Biceps'
    case 'triceps':
      return 'Triceps'
    case 'forearms':
      return 'Forearms'
    case 'core':
      return 'Core'
    case 'glutes':
      return 'Glutes'
    case 'quads':
      return 'Quads'
    case 'hamstrings':
      return 'Hamstrings'
    case 'calves':
      return 'Calves'
    case 'fullBody':
      return 'Full body'
  }
}

/**
 * Translated label for a muscle group — one literal `t()` call per group, so
 * the i18n gate can verify every key this lookup can produce against the
 * `@molecule/app-locales-muscle-group-badge` bond; a key built at runtime from
 * the group value would be invisible to it.
 *
 * @param t - The translation function from `useTranslation()`.
 * @param group - The muscle group to label.
 * @returns The label in the active locale, or the group's English default.
 */
function translatedLabel(t: TranslateFunction, group: MuscleGroup): string {
  switch (group) {
    case 'chest':
      return t('muscleGroupBadge.group.chest', {}, { defaultValue: 'Chest' })
    case 'back':
      return t('muscleGroupBadge.group.back', {}, { defaultValue: 'Back' })
    case 'shoulders':
      return t('muscleGroupBadge.group.shoulders', {}, { defaultValue: 'Shoulders' })
    case 'biceps':
      return t('muscleGroupBadge.group.biceps', {}, { defaultValue: 'Biceps' })
    case 'triceps':
      return t('muscleGroupBadge.group.triceps', {}, { defaultValue: 'Triceps' })
    case 'forearms':
      return t('muscleGroupBadge.group.forearms', {}, { defaultValue: 'Forearms' })
    case 'core':
      return t('muscleGroupBadge.group.core', {}, { defaultValue: 'Core' })
    case 'glutes':
      return t('muscleGroupBadge.group.glutes', {}, { defaultValue: 'Glutes' })
    case 'quads':
      return t('muscleGroupBadge.group.quads', {}, { defaultValue: 'Quads' })
    case 'hamstrings':
      return t('muscleGroupBadge.group.hamstrings', {}, { defaultValue: 'Hamstrings' })
    case 'calves':
      return t('muscleGroupBadge.group.calves', {}, { defaultValue: 'Calves' })
    case 'fullBody':
      return t('muscleGroupBadge.group.fullBody', {}, { defaultValue: 'Full body' })
  }
}

/**
 * Tiny anatomical glyph — a stylized human silhouette with the active
 * muscle group highlighted by `accent`. Pure SVG, no images.
 *
 * @param props - Internal sub-props.
 * @param props.group - The muscle group to highlight.
 * @param props.accent - Accent color CSS value.
 * @param props.size - Pixel size of the glyph (square).
 * @returns The rendered SVG.
 */
function MuscleGlyph({
  group,
  accent,
  size,
}: {
  group: MuscleGroup
  accent: string
  size: number
}): JSX.Element {
  // Highlight regions per group. Coordinates are in a 24x24 viewBox.
  const highlight = (() => {
    switch (group) {
      case 'chest':
        return <Rect x={9} y={6.5} width={6} height={3} rx={1} fill={accent} />
      case 'back':
        return <Rect x={9} y={7} width={6} height={4} rx={1} fill={accent} />
      case 'shoulders':
        return (
          <G fill={accent}>
            <Circle cx={8.5} cy={6.5} r={1.4} />
            <Circle cx={15.5} cy={6.5} r={1.4} />
          </G>
        )
      case 'biceps':
        return (
          <G fill={accent}>
            <Rect x={6} y={7.5} width={2} height={3.5} rx={1} />
            <Rect x={16} y={7.5} width={2} height={3.5} rx={1} />
          </G>
        )
      case 'triceps':
        return (
          <G fill={accent}>
            <Rect x={5.5} y={9} width={2} height={3} rx={1} />
            <Rect x={16.5} y={9} width={2} height={3} rx={1} />
          </G>
        )
      case 'forearms':
        return (
          <G fill={accent}>
            <Rect x={5} y={11} width={1.8} height={3} rx={0.6} />
            <Rect x={17.2} y={11} width={1.8} height={3} rx={0.6} />
          </G>
        )
      case 'core':
        return <Rect x={10} y={10.5} width={4} height={4} rx={0.8} fill={accent} />
      case 'glutes':
        return <Rect x={9} y={14} width={6} height={2.5} rx={1} fill={accent} />
      case 'quads':
        return (
          <G fill={accent}>
            <Rect x={9} y={16} width={2.5} height={4} rx={0.8} />
            <Rect x={12.5} y={16} width={2.5} height={4} rx={0.8} />
          </G>
        )
      case 'hamstrings':
        return (
          <G fill={accent}>
            <Rect x={9} y={17} width={2.5} height={3} rx={0.8} opacity={0.85} />
            <Rect x={12.5} y={17} width={2.5} height={3} rx={0.8} opacity={0.85} />
          </G>
        )
      case 'calves':
        return (
          <G fill={accent}>
            <Rect x={9.5} y={20} width={2} height={2.5} rx={0.6} />
            <Rect x={12.5} y={20} width={2} height={2.5} rx={0.6} />
          </G>
        )
      case 'fullBody':
        return <Rect x={6} y={3} width={12} height={19} rx={2} fill={accent} fillOpacity={0.2} />
    }
  })()

  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" aria-hidden focusable={false}>
      {/* Body silhouette — head + torso + limbs. */}
      <G fill="currentColor" fillOpacity={0.12} stroke="currentColor" strokeOpacity={0.4}>
        <Circle cx={12} cy={3.5} r={2} />
        <Path d="M7 6 h10 a1 1 0 0 1 1 1 v9 a1 1 0 0 1 -1 1 h-2 v5 h-2 v-5 h-2 v5 h-2 v-5 h-2 a1 1 0 0 1 -1 -1 v-9 a1 1 0 0 1 1 -1 z" />
      </G>
      {highlight}
    </Svg>
  )
}

/**
 * Anatomical muscle-group badge — a small body-silhouette glyph with the
 * targeted muscle highlighted, plus a translated label. Used by
 * workout-tracker exercise-detail pages.
 *
 * Two variants:
 * - `default` — glyph + label side-by-side.
 * - `compact` — glyph + label inline, smaller padding (good for chips).
 *
 * @param props - Component props.
 * @returns The rendered badge element.
 *
 * @example
 * ```tsx
 * <MuscleGroupBadge group="chest" />
 * <MuscleGroupBadge group="quads" variant="compact" size="sm" />
 * ```
 */
export function MuscleGroupBadge({
  group,
  label,
  variant = 'default',
  size = 'md',
  accentColor,
  dataMolId,
  className,
  children,
}: MuscleGroupBadgeProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()

  const accent = accentColor ?? ACCENT[group]
  const px = SIZE_PX[size]
  const resolvedLabel = label ?? translatedLabel(t, group)

  const wrapperClass = cm.cn(
    cm.flex({ align: 'center', gap: variant === 'compact' ? 'xs' : 'sm' }),
    // The pill's recessed surface, from the theme.
    cm.surfaceSecondary,
    className,
  )

  const wrapperStyle: CSSProperties = {
    padding: variant === 'compact' ? '0.2rem 0.5rem' : '0.4rem 0.7rem',
    borderRadius: 999,
    // The accent ring carries the group's palette color (data), not a theme tone.
    border: `1px solid ${accent}`,
    display: 'inline-flex',
  }

  return (
    <Box
      as="span"
      className={wrapperClass}
      role="group"
      aria-label={t(
        'muscleGroupBadge.group',
        { name: resolvedLabel },
        { defaultValue: '{{name}} muscle group' },
      )}
      data-mol-id={dataMolId ?? 'muscle-group-badge'}
      data-group={group}
      webStyle={wrapperStyle}
    >
      <MuscleGlyph group={group} accent={accent} size={px} />
      <Text
        as="span"
        className={cm.cn(
          cm.textSize(variant === 'compact' ? 'xs' : 'sm'),
          cm.fontWeight('semibold'),
        )}
        data-mol-id="muscle-group-label"
      >
        {resolvedLabel}
      </Text>
      {children}
    </Box>
  )
}
