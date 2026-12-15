import type { JSX } from 'solid-js'

/** Props accepted by the {@link AchievementCard} component. */
export interface AchievementCardProps {
  /** Achievement name. */
  name?: JSX.Element
  /** Description / what it took to earn. */
  description?: JSX.Element
  /** Icon / illustration slot. */
  icon?: JSX.Element
  /** Whether the user has earned this achievement. */
  earned?: boolean
  /** Earned-at display. */
  earnedAt?: JSX.Element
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
  /** Optional progress data (for in-progress achievements): the earned count out of a maximum. */
  progress?: { value: number; max: number }
  /** Optional rarity / tier label ("Legendary", "Common"). */
  tier?: JSX.Element
  /** Composable child content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
}

/** Props accepted by the {@link AchievementCardIcon} component. */
export interface AchievementCardIconProps {
  /** Icon / illustration content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AchievementCardBody} component. */
export interface AchievementCardBodyProps {
  /** Body content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AchievementCardHeader} component. */
export interface AchievementCardHeaderProps {
  /** Header content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AchievementCardTitle} component. */
export interface AchievementCardTitleProps {
  /** Title content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AchievementCardTier} component. */
export interface AchievementCardTierProps {
  /** Tier / rarity label content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AchievementCardDescription} component. */
export interface AchievementCardDescriptionProps {
  /** Description content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AchievementCardStatus} component. */
export interface AchievementCardStatusProps {
  /** Status / earned-at content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}
