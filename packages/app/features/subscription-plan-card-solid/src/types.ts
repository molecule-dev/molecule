/**
 * Types of `@molecule/app-subscription-plan-card-solid` — the Solid
 * counterpart of `@molecule/app-subscription-plan-card-react`, same props and
 * DOM.
 *
 * @module
 */

import type { JSX } from 'solid-js'

import type { KitMouseEvent } from '@molecule/app-ui'

/** Props accepted by the {@link SubscriptionPlanCard} component. */
export interface SubscriptionPlanCardProps {
  /** Plan name (e.g. "Pro", "Team", "Enterprise"). Optional when composing freely with `children`. */
  name?: JSX.Element
  /** Optional tagline / one-liner. */
  description?: JSX.Element
  /** Price string ("$19", "Free", "Custom") — apps own currency formatting. Optional when composing freely with `children`. */
  price?: JSX.Element
  /** Billing interval label ("/month", "/yr", "per seat"). */
  interval?: JSX.Element
  /** Bullet feature list. Optional when composing freely with `children`. */
  features?: JSX.Element[]
  /** Primary CTA button label. */
  ctaLabel?: JSX.Element
  /** Click / nav handler (receives the click event, as React's CTA does). */
  onCta?: (event?: KitMouseEvent) => void
  /** When set, the CTA renders as a plain anchor to this URL. */
  ctaHref?: string
  /** Visually highlight as the recommended / popular plan. */
  recommended?: boolean
  /** Optional badge content (e.g. "Most popular"). */
  badge?: JSX.Element
  /** Custom or additional card content rendered inside the card stack. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
}

/** Props for {@link SubscriptionPlanCardHeader}. */
export interface SubscriptionPlanCardHeaderProps {
  /** Header content (e.g. badge, title, and description). */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardBadge}. */
export interface SubscriptionPlanCardBadgeProps {
  /** Badge content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardTitle}. */
export interface SubscriptionPlanCardTitleProps {
  /** Plan title content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardDescription}. */
export interface SubscriptionPlanCardDescriptionProps {
  /** Supporting plan description content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardPrice}. */
export interface SubscriptionPlanCardPriceProps {
  /** Price row content (e.g. amount and billing interval). */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardAmount}. */
export interface SubscriptionPlanCardAmountProps {
  /** Primary price amount content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardInterval}. */
export interface SubscriptionPlanCardIntervalProps {
  /** Billing interval content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardFeatures}. */
export interface SubscriptionPlanCardFeaturesProps {
  /** Feature list items. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardFooter}. */
export interface SubscriptionPlanCardFooterProps {
  /** Footer / CTA actions content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
