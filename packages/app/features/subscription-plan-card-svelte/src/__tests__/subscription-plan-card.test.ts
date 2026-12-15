// @vitest-environment jsdom
/**
 * Unit tests for `SubscriptionPlanCard`, ported from
 * `@molecule/app-subscription-plan-card-react`'s own suite: the same
 * behavioral assertions, rendered with a real mount (jsdom) and the bonded
 * ClassMap.
 */
import '@molecule/app-framework-conformance/ui/setup'
import { type Component, createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
import { describe, expect, it } from 'vitest'

import { inlineStyleMismatch } from '@molecule/app-framework-conformance/ui'

import SubscriptionPlanCard from '../SubscriptionPlanCard.svelte'
import SubscriptionPlanCardAmount from '../SubscriptionPlanCardAmount.svelte'
import SubscriptionPlanCardBadge from '../SubscriptionPlanCardBadge.svelte'
import SubscriptionPlanCardDescription from '../SubscriptionPlanCardDescription.svelte'
import SubscriptionPlanCardFeatures from '../SubscriptionPlanCardFeatures.svelte'
import SubscriptionPlanCardFooter from '../SubscriptionPlanCardFooter.svelte'
import SubscriptionPlanCardHeader from '../SubscriptionPlanCardHeader.svelte'
import SubscriptionPlanCardInterval from '../SubscriptionPlanCardInterval.svelte'
import SubscriptionPlanCardPrice from '../SubscriptionPlanCardPrice.svelte'
import SubscriptionPlanCardTitle from '../SubscriptionPlanCardTitle.svelte'
import type { SubscriptionPlanCardProps } from '../types.js'

/** A snippet rendering the given markup, the way a caller fills a slot. */
const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

/** Renders any component with the given props, returning the host markup. */
const renderComponent = <Props extends Record<string, unknown>>(
  component: Component<Props>,
  props: Props,
): string => {
  const target = document.createElement('div')
  document.body.appendChild(target)
  const instance = mount(component, { target, props })
  flushSync()
  const markup = target.innerHTML
  unmount(instance)
  target.remove()
  return markup
}

/** Renders a `SubscriptionPlanCard` with the given props, returning the host markup. */
const render = (props: SubscriptionPlanCardProps): string =>
  renderComponent(SubscriptionPlanCard, props)

describe('SubscriptionPlanCard', () => {
  it('renders the name in an <h3>, the price, and the interval', () => {
    const markup = render({
      name: 'Pro',
      price: '$19',
      interval: '/mo',
      features: ['Unlimited projects'],
    })
    expect(markup).toContain('<h3')
    expect(markup).toContain('Pro')
    expect(markup).toContain('$19')
    expect(markup).toContain('/mo')
  })

  it('renders each feature with a check mark', () => {
    const markup = render({
      name: 'P',
      price: '$1',
      features: ['Feature A', 'Feature B'],
    })
    expect(markup).toContain('Feature A')
    expect(markup).toContain('Feature B')
    expect(markup.split('✓').length - 1).toBe(2)
  })

  it('renders the CTA as a button (onCta) or a link (ctaHref)', () => {
    const withClick = render({
      name: 'P',
      price: '$1',
      features: [],
      ctaLabel: 'Choose Pro',
      onCta: () => {},
    })
    expect(withClick).toContain('Choose Pro')
    const withHref = render({
      name: 'P',
      price: '$1',
      features: [],
      ctaLabel: 'Choose Pro',
      ctaHref: '/checkout',
    })
    expect(withHref).toContain('href="/checkout"')
  })

  it('highlights a recommended plan with the default badge and outline style', () => {
    const markup = render({
      name: 'P',
      price: '$1',
      features: [],
      recommended: true,
    })
    expect(markup).toContain('Recommended')
    expect(inlineStyleMismatch(markup, { outline: '2px solid currentColor' })).toBeNull()
  })

  it('renders a custom badge', () => {
    const markup = render({
      name: 'P',
      price: '$1',
      features: [],
      badge: 'Most popular',
    })
    expect(markup).toContain('Most popular')
  })

  it('forwards className', () => {
    const markup = render({
      name: 'P',
      price: '$1',
      features: [],
      className: 'spc-cls',
    })
    expect(markup).toContain('spc-cls')
  })

  it('renders children directly without requiring legacy props', () => {
    const markup = render({
      className: 'spc-custom',
      recommended: true,
      children: raw('<span data-custom>Custom plan</span>'),
    })
    expect(markup).toContain('spc-custom')
    expect(markup).toContain('Custom plan')
    expect(markup).not.toContain('<header')
    expect(markup).not.toContain('<ul')
  })

  it('renders children alongside legacy content', () => {
    const markup = render({
      name: 'Pro',
      price: '$19',
      features: ['Unlimited'],
      children: raw('<em data-extra>Billed annually</em>'),
    })
    expect(markup).toContain('Pro')
    expect(markup).toContain('Billed annually')
  })

  it('renders compound sub-components with children and className', () => {
    const parts = [
      renderComponent(SubscriptionPlanCardHeader, {
        className: 'spc-hdr',
        dataMolId: 'hdr',
        children: 'Header',
      }),
      renderComponent(SubscriptionPlanCardBadge, {
        className: 'spc-bdg',
        dataMolId: 'bdg',
        children: 'Popular',
      }),
      renderComponent(SubscriptionPlanCardTitle, {
        className: 'spc-ttl',
        dataMolId: 'ttl',
        children: 'Pro',
      }),
      renderComponent(SubscriptionPlanCardDescription, {
        className: 'spc-desc',
        dataMolId: 'desc',
        children: 'For teams',
      }),
      renderComponent(SubscriptionPlanCardPrice, {
        className: 'spc-pr',
        dataMolId: 'pr',
        children: '$19/mo',
      }),
      renderComponent(SubscriptionPlanCardAmount, {
        className: 'spc-amt',
        dataMolId: 'amt',
        children: '$19',
      }),
      renderComponent(SubscriptionPlanCardInterval, {
        className: 'spc-int',
        dataMolId: 'int',
        children: '/mo',
      }),
      renderComponent(SubscriptionPlanCardFeatures, {
        className: 'spc-feat',
        dataMolId: 'feat',
        children: raw('<li>Unlimited</li>'),
      }),
      renderComponent(SubscriptionPlanCardFooter, {
        className: 'spc-ftr',
        dataMolId: 'ftr',
        children: 'Choose',
      }),
    ].join('')
    for (const token of [
      'spc-hdr',
      'spc-bdg',
      'spc-ttl',
      'spc-desc',
      'spc-pr',
      'spc-amt',
      'spc-int',
      'spc-feat',
      'spc-ftr',
      'For teams',
    ]) {
      expect(parts).toContain(token)
    }
  })
})
