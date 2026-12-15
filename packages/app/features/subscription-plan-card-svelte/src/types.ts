/**
 * Types of `@molecule/app-subscription-plan-card-svelte` — the Svelte
 * counterpart of `@molecule/app-subscription-plan-card-react`, same props and
 * DOM.
 *
 * @module
 */

import type { Snippet } from 'svelte'

/** Props accepted by the {@link SubscriptionPlanCard} component. */
export interface SubscriptionPlanCardProps {
  /** Plan name (e.g. "Pro", "Team", "Enterprise") — a snippet or a plain string. Optional when composing freely with `children`. */
  name?: Snippet | string
  /** Optional tagline / one-liner — a snippet or a plain string. */
  description?: Snippet | string
  /** Price string ("$19", "Free", "Custom") — a snippet or a plain string. Optional when composing freely with `children`. */
  price?: Snippet | string
  /** Billing interval label ("/month", "/yr", "per seat") — a snippet or a plain string. */
  interval?: Snippet | string
  /** Bullet feature list; each entry is a snippet or a plain string. Optional when composing freely with `children`. */
  features?: (Snippet | string)[]
  /** Primary CTA button label — a snippet or a plain string. */
  ctaLabel?: Snippet | string
  /** Click / nav handler (receives the click event, as React's CTA does). */
  onCta?: (event?: MouseEvent) => void
  /** When set, the CTA renders as a plain anchor to this URL. */
  ctaHref?: string
  /** Visually highlight as the recommended / popular plan. */
  recommended?: boolean
  /** Optional badge content (e.g. "Most popular") — a snippet or a plain string. */
  badge?: Snippet | string
  /** Custom or additional card content rendered inside the card stack. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
}

/** Props for {@link SubscriptionPlanCardHeader}. */
export interface SubscriptionPlanCardHeaderProps {
  /** Header content (e.g. badge, title, and description). */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardBadge}. */
export interface SubscriptionPlanCardBadgeProps {
  /** Badge content. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardTitle}. */
export interface SubscriptionPlanCardTitleProps {
  /** Plan title content. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardDescription}. */
export interface SubscriptionPlanCardDescriptionProps {
  /** Supporting plan description content. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardPrice}. */
export interface SubscriptionPlanCardPriceProps {
  /** Price row content (e.g. amount and billing interval). */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardAmount}. */
export interface SubscriptionPlanCardAmountProps {
  /** Primary price amount content. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardInterval}. */
export interface SubscriptionPlanCardIntervalProps {
  /** Billing interval content. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardFeatures}. */
export interface SubscriptionPlanCardFeaturesProps {
  /** Feature list items. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardFooter}. */
export interface SubscriptionPlanCardFooterProps {
  /** Footer / CTA actions content. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
