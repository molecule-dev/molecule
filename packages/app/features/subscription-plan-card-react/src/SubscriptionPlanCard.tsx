import type { JSX, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Button, Card } from '@molecule/app-ui-react'
import { Box, Link, Text } from '@molecule/app-ui-react/elements'

import {
  SubscriptionPlanCardAmount,
  SubscriptionPlanCardBadge,
  SubscriptionPlanCardDescription,
  SubscriptionPlanCardFeatures,
  SubscriptionPlanCardHeader,
  SubscriptionPlanCardInterval,
  SubscriptionPlanCardPrice,
  SubscriptionPlanCardTitle,
} from './SubscriptionPlanCardParts.js'

/** Props for the {@link SubscriptionPlanCard} component. */
export interface SubscriptionPlanCardProps {
  /** Plan name (e.g. "Pro", "Team", "Enterprise"). Optional when composing freely with `children`. */
  name?: ReactNode
  /** Optional tagline / one-liner. */
  description?: ReactNode
  /** Price string ("$19", "Free", "Custom") — apps own currency formatting. Optional when composing freely with `children`. */
  price?: ReactNode
  /** Billing interval label ("/month", "/yr", "per seat"). */
  interval?: ReactNode
  /** Bullet feature list. Optional when composing freely with `children`. */
  features?: ReactNode[]
  /** Primary CTA button label. */
  ctaLabel?: ReactNode
  /** Click / nav handler. */
  onCta?: () => void
  ctaHref?: string
  /** Visually highlight as the recommended / popular plan. */
  recommended?: boolean
  /** Optional badge content (e.g. "Most popular"). */
  badge?: ReactNode
  /** Custom or additional card content rendered inside the card stack. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
}

/**
 * Pricing / subscription plan card. Renders header (badge + name +
 * description), price + interval, feature checklist, and a primary
 * CTA (button or link).
 * @param props - Component props (see {@link SubscriptionPlanCardProps}).
 */
export function SubscriptionPlanCard({
  name,
  description: descriptionProp,
  price,
  interval: intervalProp,
  features,
  ctaLabel: ctaLabelProp,
  onCta,
  ctaHref,
  recommended,
  badge: badgeProp,
  children,
  className,
}: SubscriptionPlanCardProps): JSX.Element {
  const description = slot(descriptionProp)
  const interval = slot(intervalProp)
  const ctaLabel = slot(ctaLabelProp)
  const badge = slot(badgeProp)
  const hasLegacy =
    slot(name) != null ||
    description != null ||
    slot(price) != null ||
    interval != null ||
    features !== undefined ||
    ctaLabel != null ||
    badge != null
  const showLegacy = slot(children) == null || hasLegacy
  const cm = getClassMap()
  const { t } = useTranslation()
  const cta = ctaHref ? (
    <Link to={ctaHref}>
      <Button variant="solid" color={recommended ? 'primary' : 'secondary'}>
        {ctaLabel}
      </Button>
    </Link>
  ) : (
    <Button variant="solid" color={recommended ? 'primary' : 'secondary'} onClick={onCta}>
      {ctaLabel}
    </Button>
  )
  return (
    <Card
      className={className}
      style={recommended ? { outline: '2px solid currentColor', outlineOffset: -2 } : undefined}
    >
      <Box as="div" className={cm.stack(4)}>
        {showLegacy && (
          <>
            <SubscriptionPlanCardHeader>
              {(badge || recommended) && (
                <SubscriptionPlanCardBadge>
                  {badge ?? t('plan.recommended', {}, { defaultValue: 'Recommended' })}
                </SubscriptionPlanCardBadge>
              )}
              <SubscriptionPlanCardTitle>{name}</SubscriptionPlanCardTitle>
              {description && (
                <SubscriptionPlanCardDescription>{description}</SubscriptionPlanCardDescription>
              )}
            </SubscriptionPlanCardHeader>
            <SubscriptionPlanCardPrice>
              <SubscriptionPlanCardAmount>{price}</SubscriptionPlanCardAmount>
              {interval && <SubscriptionPlanCardInterval>{interval}</SubscriptionPlanCardInterval>}
            </SubscriptionPlanCardPrice>
            <SubscriptionPlanCardFeatures>
              {(features ?? []).map((f, i) => (
                <Box as="li" key={i} className={cm.flex({ align: 'start', gap: 'sm' })}>
                  <Text as="span" aria-hidden>
                    ✓
                  </Text>
                  <Box as="span" className={cm.textSize('sm')}>
                    {f}
                  </Box>
                </Box>
              ))}
            </SubscriptionPlanCardFeatures>
            {ctaLabel && cta}
          </>
        )}
        {children}
      </Box>
    </Card>
  )
}
