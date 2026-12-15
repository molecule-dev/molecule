/**
 * Types for the Vue pricing / subscription plan card.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

/** Props for the {@link SubscriptionPlanCard} component. */
export interface SubscriptionPlanCardProps {
  /**
   * Plan name (e.g. "Pro", "Team", "Enterprise"). Passed as a prop or as the
   * same-named slot — both work.
   */
  name?: VNodeChild
  /** Optional tagline / one-liner — a prop or the same-named slot. */
  description?: VNodeChild
  /**
   * Price string ("$19", "Free", "Custom") — apps own currency formatting.
   * Passed as a prop or as the same-named slot.
   */
  price?: VNodeChild
  /** Billing interval label ("/month", "/yr", "per seat") — a prop or the same-named slot. */
  interval?: VNodeChild
  /** Bullet feature list. Optional when composing freely with `children`. */
  features?: VNodeChild[]
  /** Primary CTA button label — a prop or the same-named slot. */
  ctaLabel?: VNodeChild
  /** Click / nav handler (receives the click event, as React's CTA does). */
  onCta?: (event?: MouseEvent) => void
  /** When set, the CTA renders as a plain anchor to this URL. */
  ctaHref?: string
  /** Visually highlight as the recommended / popular plan. */
  recommended?: boolean
  /** Optional badge content (e.g. "Most popular") — a prop or the same-named slot. */
  badge?: VNodeChild
  /** Custom or additional card content rendered inside the card stack. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
}

/** Props for {@link SubscriptionPlanCardHeader}. */
export interface SubscriptionPlanCardHeaderProps {
  /** Header content (e.g. badge, title, and description). */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardBadge}. */
export interface SubscriptionPlanCardBadgeProps {
  /** Badge content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardTitle}. */
export interface SubscriptionPlanCardTitleProps {
  /** Plan title content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardDescription}. */
export interface SubscriptionPlanCardDescriptionProps {
  /** Supporting plan description content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardPrice}. */
export interface SubscriptionPlanCardPriceProps {
  /** Price row content (e.g. amount and billing interval). */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardAmount}. */
export interface SubscriptionPlanCardAmountProps {
  /** Primary price amount content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardInterval}. */
export interface SubscriptionPlanCardIntervalProps {
  /** Billing interval content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardFeatures}. */
export interface SubscriptionPlanCardFeaturesProps {
  /** Feature list items. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardFooter}. */
export interface SubscriptionPlanCardFooterProps {
  /** Footer / CTA actions content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
