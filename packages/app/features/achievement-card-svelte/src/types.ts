import type { Snippet } from 'svelte'

/** Props accepted by the {@link AchievementCard} component. */
export interface AchievementCardProps {
  /** Achievement name: a snippet, or a plain string. */
  name?: Snippet | string
  /** Description / what it took to earn: a snippet, or a plain string. */
  description?: Snippet | string
  /** Icon / illustration slot: a snippet, or a plain string. */
  icon?: Snippet | string
  /** Whether the user has earned this achievement. */
  earned?: boolean
  /** Earned-at display: a snippet, or a plain string. */
  earnedAt?: Snippet | string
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
  /** Optional rarity / tier label ("Legendary", "Common"): a snippet, or a plain string. */
  tier?: Snippet | string
  /** Composable child content. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
}

/** Props accepted by the {@link AchievementCardIcon} component. */
export interface AchievementCardIconProps {
  /** Icon / illustration content. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AchievementCardBody} component. */
export interface AchievementCardBodyProps {
  /** Body content. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AchievementCardHeader} component. */
export interface AchievementCardHeaderProps {
  /** Header content. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AchievementCardTitle} component. */
export interface AchievementCardTitleProps {
  /** Title content. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AchievementCardTier} component. */
export interface AchievementCardTierProps {
  /** Tier / rarity label content. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AchievementCardDescription} component. */
export interface AchievementCardDescriptionProps {
  /** Description content. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AchievementCardStatus} component. */
export interface AchievementCardStatusProps {
  /** Status / earned-at content. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}
