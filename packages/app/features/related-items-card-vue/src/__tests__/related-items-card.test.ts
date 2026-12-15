// @vitest-environment jsdom
/**
 * Unit tests for the Vue `RelatedItemsCard` — a port of
 * `@molecule/app-related-items-card-react/src/__tests__/related-items-card.test.tsx`:
 * the same behavioral assertions, rendered with Vue in jsdom and asserted on
 * the markup the component produces.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

// A ClassMap proxy echoing each accessed member back as its token (e.g.
// `stack`), so tests can assert which cm.* class was applied without a real
// bond — the same mock the React tests use.
vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_t, prop) {
        if (prop === 'cn') {
          return (...cls: unknown[]) =>
            cls
              .flat(Infinity)
              .map((c) => (typeof c === 'function' ? c() : c))
              .filter((c) => typeof c === 'string' && c.length > 0)
              .join(' ')
        }
        const token = String(prop)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

// The Card marker the React tests mock `@molecule/app-ui-react` with: a
// `data-card` element carrying the className it received. `data-mol-id`
// arrives as a fallthrough attribute on the root element.
vi.mock('@molecule/app-ui-vue', async (importOriginal) => {
  const { defineComponent, h } = await import('vue')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    Card: defineComponent({
      name: 'Card',
      props: { className: String },
      setup(props, { slots }) {
        return () => h('div', { 'data-card': '', class: props.className }, slots.default?.())
      },
    }),
  }
})

import { createApp, defineComponent, h, type VNodeChild } from 'vue'

import { RelatedItemsCard } from '../RelatedItemsCard.js'
import {
  RelatedItemsCardActions,
  RelatedItemsCardEmpty,
  RelatedItemsCardHeader,
  RelatedItemsCardHeading,
  RelatedItemsCardItem,
  RelatedItemsCardList,
  RelatedItemsCardTitle,
} from '../RelatedItemsCardParts.js'

afterEach(() => {
  document.body.innerHTML = ''
})

/**
 * The props of {@link RelatedItemsCard}: the component declares its runtime
 * props inline (each node prop may also arrive as a same-named slot), so
 * derive them from its public instance rather than restating the contract.
 */
type CardProps = InstanceType<typeof RelatedItemsCard>['$props']

/** Renders a {@link RelatedItemsCard} and returns the markup it produced. */
const render = (props: CardProps, slots?: Record<string, () => VNodeChild[]>): string => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(RelatedItemsCard, props, slots) }))
  app.mount(host)
  const markup = host.innerHTML
  app.unmount()
  host.remove()
  return markup
}

interface Item {
  name: string
}

/** The React tests' item list and renderer. */
const items: Item[] = [{ name: 'Deal A' }, { name: 'Deal B' }]
const renderItem = (item: Item): VNodeChild => h('span', { 'data-item': item.name }, item.name)

describe('RelatedItemsCard', () => {
  it('renders the title in an <h3> and each item', () => {
    const markup = render({ title: 'Deals', items, renderItem })
    expect(markup).toContain('<h3')
    expect(markup).toContain('Deals')
    expect(markup).toContain('data-item="Deal A"')
    expect(markup).toContain('data-item="Deal B"')
  })

  it('renders the icon and headerActions slots', () => {
    const markup = render(
      { title: 'T', items, renderItem },
      {
        icon: () => [h('span', { 'data-icon': '' })],
        headerActions: () => [h('button', { 'data-actions': '' })],
      },
    )
    expect(markup).toContain('data-icon=""')
    expect(markup).toContain('data-actions=""')
  })

  it('renders the emptyState when items is empty', () => {
    const markup = render(
      { title: 'T', items: [], renderItem },
      { emptyState: () => [h('p', { 'data-empty': '' }, 'No related items')] },
    )
    expect(markup).toContain('data-empty=""')
  })

  it('renders a "View all" link when viewAllHref is supplied', () => {
    const markup = render({ title: 'T', items, renderItem, viewAllHref: '/deals' })
    expect(markup).toContain('href="/deals"')
    expect(markup).toContain('View all')
  })

  it('still renders every item row when onItemClick is supplied', () => {
    const markup = render({ title: 'T', items, renderItem, onItemClick: () => {} })
    expect(markup.match(/<li/g) ?? []).toHaveLength(2)
    expect(markup).toContain('data-item="Deal A"')
    expect(markup).toContain('data-item="Deal B"')
  })

  it('sets data-mol-id and forwards className onto the Card', () => {
    const markup = render({
      title: 'T',
      items,
      renderItem,
      dataMolId: 'ric-x',
      className: 'ric-cls',
    })
    expect(markup).toContain('data-mol-id="ric-x"')
    expect(markup).toContain('ric-cls')
  })

  it('renders the title and icon when passed as same-named slots', () => {
    const markup = render(
      { items, renderItem },
      {
        title: () => [h('strong', 'Deals')],
        icon: () => [h('span', { 'data-icon': '' })],
      },
    )
    expect(markup).toContain('<strong>Deals</strong>')
    expect(markup).toContain('data-icon=""')
  })

  it('renders children below the legacy related items content', () => {
    const markup = render(
      { title: 'Deals', items, renderItem },
      { default: () => [h('div', { 'data-footer': '' }, 'Footer note')] },
    )
    expect(markup).toContain('Deals')
    expect(markup).toContain('data-footer=""')
    expect(markup).toContain('Footer note')
  })

  it('renders custom children without legacy title, items, or renderItem props', () => {
    const markup = render(
      { className: 'custom-ric', dataMolId: 'ric-custom' },
      { default: () => [h('div', { 'data-custom': '' }, 'Custom body')] },
    )
    expect(markup).toContain('custom-ric')
    expect(markup).toContain('data-mol-id="ric-custom"')
    expect(markup).toContain('Custom body')
    expect(markup).not.toContain('<header')
    expect(markup).not.toContain('<ul')
  })

  it('composes compound sub-components with className and dataMolId', () => {
    const markup = render(
      {},
      {
        default: () => [
          h(
            RelatedItemsCardHeader,
            { className: 'hdr-cls', dataMolId: 'ric-hdr' },
            {
              default: () => [
                h(
                  RelatedItemsCardHeading,
                  { className: 'hdg-cls', dataMolId: 'ric-hdg' },
                  {
                    default: () => [
                      h(
                        RelatedItemsCardTitle,
                        { className: 'ttl-cls', dataMolId: 'ric-ttl' },
                        { default: () => ['Deals'] },
                      ),
                    ],
                  },
                ),
                h(
                  RelatedItemsCardActions,
                  { className: 'act-cls', dataMolId: 'ric-act' },
                  { default: () => ['Add'] },
                ),
              ],
            },
          ),
          h(
            RelatedItemsCardList,
            { className: 'lst-cls', dataMolId: 'ric-lst' },
            {
              default: () => [
                h(
                  RelatedItemsCardItem,
                  { className: 'itm-cls', dataMolId: 'ric-itm' },
                  { default: () => ['Deal A'] },
                ),
              ],
            },
          ),
          h(
            RelatedItemsCardEmpty,
            { className: 'emp-cls', dataMolId: 'ric-emp' },
            { default: () => ['None'] },
          ),
        ],
      },
    )
    expect(markup).toContain('hdr-cls')
    expect(markup).toContain('data-mol-id="ric-hdr"')
    expect(markup).toContain('hdg-cls')
    expect(markup).toContain('data-mol-id="ric-hdg"')
    expect(markup).toContain('ttl-cls')
    expect(markup).toContain('data-mol-id="ric-ttl"')
    expect(markup).toContain('act-cls')
    expect(markup).toContain('data-mol-id="ric-act"')
    expect(markup).toContain('lst-cls')
    expect(markup).toContain('data-mol-id="ric-lst"')
    expect(markup).toContain('itm-cls')
    expect(markup).toContain('data-mol-id="ric-itm"')
    expect(markup).toContain('emp-cls')
    expect(markup).toContain('data-mol-id="ric-emp"')
  })
})
