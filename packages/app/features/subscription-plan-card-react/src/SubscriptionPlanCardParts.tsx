import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link SubscriptionPlanCardHeader}. */
export interface SubscriptionPlanCardHeaderProps {
  /** Header content (e.g. badge, title, and description). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardBadge}. */
export interface SubscriptionPlanCardBadgeProps {
  /** Badge content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardTitle}. */
export interface SubscriptionPlanCardTitleProps {
  /** Plan title content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardDescription}. */
export interface SubscriptionPlanCardDescriptionProps {
  /** Supporting plan description content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardPrice}. */
export interface SubscriptionPlanCardPriceProps {
  /** Price row content (e.g. amount and billing interval). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardAmount}. */
export interface SubscriptionPlanCardAmountProps {
  /** Primary price amount content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardInterval}. */
export interface SubscriptionPlanCardIntervalProps {
  /** Billing interval content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardFeatures}. */
export interface SubscriptionPlanCardFeaturesProps {
  /** Feature list items. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link SubscriptionPlanCardFooter}. */
export interface SubscriptionPlanCardFooterProps {
  /** Footer / CTA actions content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Header container for {@link SubscriptionPlanCard}.
 *
 * @param props - Component props (see {@link SubscriptionPlanCardHeaderProps}).
 * @returns The rendered header element.
 */
export function SubscriptionPlanCardHeader({
  children,
  className,
  dataMolId,
}: SubscriptionPlanCardHeaderProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="header" className={cm.cn(cm.stack(1 as const), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Badge label for {@link SubscriptionPlanCard}.
 *
 * @param props - Component props (see {@link SubscriptionPlanCardBadgeProps}).
 * @returns The rendered badge element.
 */
export function SubscriptionPlanCardBadge({
  children,
  className,
  dataMolId,
}: SubscriptionPlanCardBadgeProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="span"
      className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Plan name heading for {@link SubscriptionPlanCard}.
 *
 * @param props - Component props (see {@link SubscriptionPlanCardTitleProps}).
 * @returns The rendered title element.
 */
export function SubscriptionPlanCardTitle({
  children,
  className,
  dataMolId,
}: SubscriptionPlanCardTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h3"
      className={cm.cn(cm.textSize('xl'), cm.fontWeight('bold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/**
 * Plan description paragraph for {@link SubscriptionPlanCard}.
 *
 * @param props - Component props (see {@link SubscriptionPlanCardDescriptionProps}).
 * @returns The rendered description element.
 */
export function SubscriptionPlanCardDescription({
  children,
  className,
  dataMolId,
}: SubscriptionPlanCardDescriptionProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text as="p" className={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
      {children}
    </Text>
  )
}

/**
 * Baseline-aligned price row for {@link SubscriptionPlanCard}.
 *
 * @param props - Component props (see {@link SubscriptionPlanCardPriceProps}).
 * @returns The rendered price row element.
 */
export function SubscriptionPlanCardPrice({
  children,
  className,
  dataMolId,
}: SubscriptionPlanCardPriceProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'baseline', gap: 'xs' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Primary price amount text for {@link SubscriptionPlanCard}.
 *
 * @param props - Component props (see {@link SubscriptionPlanCardAmountProps}).
 * @returns The rendered amount element.
 */
export function SubscriptionPlanCardAmount({
  children,
  className,
  dataMolId,
}: SubscriptionPlanCardAmountProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="span"
      className={cm.cn(cm.textSize('4xl'), cm.fontWeight('bold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Billing interval label for {@link SubscriptionPlanCard}.
 *
 * @param props - Component props (see {@link SubscriptionPlanCardIntervalProps}).
 * @returns The rendered interval element.
 */
export function SubscriptionPlanCardInterval({
  children,
  className,
  dataMolId,
}: SubscriptionPlanCardIntervalProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="span" className={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Feature checklist container for {@link SubscriptionPlanCard}.
 *
 * @param props - Component props (see {@link SubscriptionPlanCardFeaturesProps}).
 * @returns The rendered feature list element.
 */
export function SubscriptionPlanCardFeatures({
  children,
  className,
  dataMolId,
}: SubscriptionPlanCardFeaturesProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="ul" className={cm.cn(cm.stack(2), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Footer / CTA container for {@link SubscriptionPlanCard}.
 *
 * @param props - Component props (see {@link SubscriptionPlanCardFooterProps}).
 * @returns The rendered footer element.
 */
export function SubscriptionPlanCardFooter({
  children,
  className,
  dataMolId,
}: SubscriptionPlanCardFooterProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}
