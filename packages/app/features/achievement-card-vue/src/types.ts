/**
 * Types for the Vue badge / achievement unlock card — `@molecule/app-achievement-card-react`'s
 * prop shapes with Vue's node type.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

/** Props accepted by the {@link AchievementCard} component. */
export interface AchievementCardProps {
  /**
   * Achievement name (a node, also accepted as the same-named slot). Required
   * by the component: one of the prop and the slot must carry it.
   */
  name?: VNodeChild
  /** Description / what it took to earn (a node, or its same-named slot). */
  description?: VNodeChild
  /**
   * Icon / illustration slot (a node, or its same-named slot). Required by the
   * component: one of the prop and the slot must carry it.
   */
  icon?: VNodeChild
  /** Whether the user has earned this achievement. */
  earned?: boolean
  /** Earned-at display (a node, or its same-named slot). */
  earnedAt?: VNodeChild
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
  /** Optional rarity / tier label ("Legendary", "Common"), a node or its same-named slot. */
  tier?: VNodeChild
  /** Composable child content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
}

/** Props accepted by the {@link AchievementCardIcon} component. */
export interface AchievementCardIconProps {
  /** Icon / illustration content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AchievementCardBody} component. */
export interface AchievementCardBodyProps {
  /** Body content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AchievementCardHeader} component. */
export interface AchievementCardHeaderProps {
  /** Header content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AchievementCardTitle} component. */
export interface AchievementCardTitleProps {
  /** Title content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AchievementCardTier} component. */
export interface AchievementCardTierProps {
  /** Tier / rarity label content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AchievementCardDescription} component. */
export interface AchievementCardDescriptionProps {
  /** Description content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AchievementCardStatus} component. */
export interface AchievementCardStatusProps {
  /** Status / earned-at content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}
