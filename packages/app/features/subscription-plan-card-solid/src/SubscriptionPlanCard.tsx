/**
 * Solid pricing / subscription plan card: badge + name + description, price +
 * interval, feature checklist and a primary CTA (button or link).
 *
 * Solid counterpart of `@molecule/app-subscription-plan-card-react`'s
 * `SubscriptionPlanCard` — the same props (React names), the same DOM for the
 * same input.
 *
 * @module
 */

import { type Component, For, type JSX, Show } from 'solid-js'

import { rendersNode, resolveNode, useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Button, Card } from '@molecule/app-ui-solid'

import {
  SubscriptionPlanCardAmount,
  SubscriptionPlanCardBadge,
  SubscriptionPlanCardDescription,
  SubscriptionPlanCardFeatures,
  SubscriptionPlanCardHeader,
  SubscriptionPlanCardInterval,
  SubscriptionPlanCardPrice,
  SubscriptionPlanCardTitle,
} from './SubscriptionPlanCardParts.jsx'
import type { SubscriptionPlanCardProps } from './types.js'

/**
 * Pricing / subscription plan card. Renders header (badge + name +
 * description), price + interval, feature checklist, and a primary
 * CTA (button or link).
 *
 * @param props - Component props (see {@link SubscriptionPlanCardProps}).
 * @returns The rendered subscription plan card.
 */
export const SubscriptionPlanCard: Component<SubscriptionPlanCardProps> = (props) => {
  const cm = getClassMap()
  const { t } = useTranslation()
  const children = resolveNode(() => props.children)
  const name = resolveNode(() => props.name)
  const description = resolveNode(() => props.description)
  const price = resolveNode(() => props.price)
  const interval = resolveNode(() => props.interval)
  const ctaLabel = resolveNode(() => props.ctaLabel)
  const badge = resolveNode(() => props.badge)

  const showLegacy = (): boolean =>
    !rendersNode(children()) ||
    props.features !== undefined ||
    [name, description, price, interval, ctaLabel, badge].some((node) => rendersNode(node()))

  const cta = (): JSX.Element => {
    const button = (withHandler: boolean): JSX.Element => (
      <Button
        variant="solid"
        color={props.recommended ? 'primary' : 'secondary'}
        onClick={withHandler ? (event) => props.onCta?.(event) : undefined}
      >
        {ctaLabel()}
      </Button>
    )
    return props.ctaHref ? <a href={props.ctaHref}>{button(false)}</a> : button(true)
  }

  return (
    <Card
      className={props.className}
      style={
        props.recommended ? { outline: '2px solid currentColor', outlineOffset: -2 } : undefined
      }
    >
      <div class={cm.stack(4)}>
        <Show when={showLegacy()}>
          <SubscriptionPlanCardHeader>
            <Show when={rendersNode(badge()) || Boolean(props.recommended)}>
              <SubscriptionPlanCardBadge>
                {rendersNode(badge())
                  ? badge()
                  : t('plan.recommended', {}, { defaultValue: 'Recommended' })}
              </SubscriptionPlanCardBadge>
            </Show>
            <SubscriptionPlanCardTitle>{name()}</SubscriptionPlanCardTitle>
            <Show when={rendersNode(description())}>
              <SubscriptionPlanCardDescription>{description()}</SubscriptionPlanCardDescription>
            </Show>
          </SubscriptionPlanCardHeader>
          <SubscriptionPlanCardPrice>
            <SubscriptionPlanCardAmount>{price()}</SubscriptionPlanCardAmount>
            <Show when={rendersNode(interval())}>
              <SubscriptionPlanCardInterval>{interval()}</SubscriptionPlanCardInterval>
            </Show>
          </SubscriptionPlanCardPrice>
          <SubscriptionPlanCardFeatures>
            <For each={props.features ?? []}>
              {(feature) => (
                <li class={cm.flex({ align: 'start', gap: 'sm' })}>
                  <span aria-hidden="true">✓</span>
                  <span class={cm.textSize('sm')}>{feature}</span>
                </li>
              )}
            </For>
          </SubscriptionPlanCardFeatures>
          <Show when={rendersNode(ctaLabel())}>{cta()}</Show>
        </Show>
        {children()}
      </div>
    </Card>
  )
}
