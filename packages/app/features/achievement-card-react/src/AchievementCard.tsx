import type { ReactElement, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link AchievementCard}. */
export interface AchievementCardProps {
  /** Achievement name. */
  name?: ReactNode
  /** Description / what it took to earn. */
  description?: ReactNode
  /** Icon / illustration slot. */
  icon?: ReactNode
  /** Whether the user has earned this achievement. */
  earned?: boolean
  /** Earned-at display. */
  earnedAt?: ReactNode
  /**
   * Label shown before `earnedAt` on earned achievements. Overrides the
   * translated / `defaultValue` `'Earned'` (prop > `t()` > default).
   */
  earnedLabel?: string
  /**
   * Label shown on locked achievements (not earned, no progress). Overrides
   * the translated / `defaultValue` `'Locked'` (prop > `t()` > default).
   */
  lockedLabel?: string
  /** Optional progress data (for in-progress achievements). */
  progress?: { value: number; max: number }
  /** Optional rarity / tier label ("Legendary", "Common"). */
  tier?: ReactNode
  /** Composable child content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
}

/** Props for {@link AchievementCardIcon}. */
export interface AchievementCardIconProps {
  /** Icon / illustration content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props for {@link AchievementCardBody}. */
export interface AchievementCardBodyProps {
  /** Body content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props for {@link AchievementCardHeader}. */
export interface AchievementCardHeaderProps {
  /** Header content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props for {@link AchievementCardTitle}. */
export interface AchievementCardTitleProps {
  /** Title content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props for {@link AchievementCardTier}. */
export interface AchievementCardTierProps {
  /** Tier / rarity label content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props for {@link AchievementCardDescription}. */
export interface AchievementCardDescriptionProps {
  /** Description content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props for {@link AchievementCardStatus}. */
export interface AchievementCardStatusProps {
  /** Status / earned-at content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/**
 * Icon / illustration container for a composed {@link AchievementCard}.
 * @param props - Component props (see {@link AchievementCardIconProps}).
 */
export function AchievementCardIcon({
  children,
  className,
  dataMolId,
}: AchievementCardIconProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.shrink0, className)}
      webStyle={{ fontSize: 36 }}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Content column for a composed {@link AchievementCard}.
 * @param props - Component props (see {@link AchievementCardBodyProps}).
 */
export function AchievementCardBody({
  children,
  className,
  dataMolId,
}: AchievementCardBodyProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex1, cm.stack(1 as const), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Header row holding the title and tier in a composed {@link AchievementCard}.
 * @param props - Component props (see {@link AchievementCardHeaderProps}).
 */
export function AchievementCardHeader({
  children,
  className,
  dataMolId,
}: AchievementCardHeaderProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="header"
      className={cm.cn(cm.flex({ align: 'baseline', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Title heading (`<h3>`) for a composed {@link AchievementCard}.
 * @param props - Component props (see {@link AchievementCardTitleProps}).
 */
export function AchievementCardTitle({
  children,
  className,
  dataMolId,
}: AchievementCardTitleProps): ReactElement {
  const cm = getClassMap()
  return (
    <Text
      as="h3"
      className={cm.cn(cm.textSize('base'), cm.fontWeight('bold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/**
 * Tier / rarity label for a composed {@link AchievementCard}.
 * @param props - Component props (see {@link AchievementCardTierProps}).
 */
export function AchievementCardTier({
  children,
  className,
  dataMolId,
}: AchievementCardTierProps): ReactElement {
  const cm = getClassMap()
  return (
    <Text
      as="span"
      className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/**
 * Description paragraph for a composed {@link AchievementCard}.
 * @param props - Component props (see {@link AchievementCardDescriptionProps}).
 */
export function AchievementCardDescription({
  children,
  className,
  dataMolId,
}: AchievementCardDescriptionProps): ReactElement {
  const cm = getClassMap()
  return (
    <Text as="p" className={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
      {children}
    </Text>
  )
}

/**
 * Status / earned-at line for a composed {@link AchievementCard}.
 * @param props - Component props (see {@link AchievementCardStatusProps}).
 */
export function AchievementCardStatus({
  children,
  className,
  dataMolId,
}: AchievementCardStatusProps): ReactElement {
  const cm = getClassMap()
  return (
    <Text as="span" className={cm.cn(cm.textSize('xs'), className)} data-mol-id={dataMolId}>
      {children}
    </Text>
  )
}

/**
 * Badge / achievement unlock card — icon + name + description + earned
 * state. Locked achievements render greyed-out. Compose freely with
 * `children` and the `AchievementCard*` sub-components, or pass legacy props.
 * @param props - Component props (see {@link AchievementCardProps}).
 */
export function AchievementCard({
  name: nameProp,
  description: descriptionProp,
  icon: iconProp,
  earned,
  earnedAt: earnedAtProp,
  earnedLabel,
  lockedLabel,
  progress,
  tier: tierProp,
  children,
  className,
}: AchievementCardProps): ReactElement {
  const icon = slot(iconProp)
  const name = slot(nameProp)
  const description = slot(descriptionProp)
  const tier = slot(tierProp)
  const earnedAt = slot(earnedAtProp)
  const hasLegacy =
    icon !== undefined ||
    name !== undefined ||
    description !== undefined ||
    tier !== undefined ||
    earnedAt !== undefined ||
    progress !== undefined ||
    earnedLabel !== undefined ||
    lockedLabel !== undefined
  const { t } = useTranslation()
  const cm = getClassMap()
  const earnedText =
    earnedLabel ?? t('achievementCard.earned', undefined, { defaultValue: 'Earned' })
  const lockedText =
    lockedLabel ?? t('achievementCard.locked', undefined, { defaultValue: 'Locked' })
  return (
    <Card
      className={className}
      style={!earned ? { opacity: 0.5, filter: 'grayscale(0.6)' } : undefined}
    >
      {hasLegacy && (
        <Box as="div" className={cm.flex({ align: 'start', gap: 'md' })}>
          <Box as="div" className={cm.shrink0} webStyle={{ fontSize: 36 }}>
            {icon}
          </Box>
          <Box as="div" className={cm.cn(cm.flex1, cm.stack(1 as const))}>
            <Box as="header" className={cm.flex({ align: 'baseline', gap: 'sm' })}>
              <Text as="h3" className={cm.cn(cm.textSize('base'), cm.fontWeight('bold'))}>
                {name}
              </Text>
              {tier && (
                <Text as="span" className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
                  {tier}
                </Text>
              )}
            </Box>
            {description && (
              <Text as="p" className={cm.textSize('sm')}>
                {description}
              </Text>
            )}
            {earned ? (
              earnedAt && (
                <Text as="span" className={cm.textSize('xs')}>
                  {earnedText} {earnedAt}
                </Text>
              )
            ) : progress ? (
              <Box as="div" className={cm.cn(cm.progress(), cm.progressHeight('sm'))}>
                <Box
                  as="div"
                  className={cm.cn(cm.progressBar(), cm.progressColor('primary'))}
                  style={{ width: `${Math.min(100, (progress.value / progress.max) * 100)}%` }}
                />
              </Box>
            ) : (
              <Text as="span" className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
                {lockedText}
              </Text>
            )}
          </Box>
        </Box>
      )}
      {children}
    </Card>
  )
}
