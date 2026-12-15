// @vitest-environment jsdom
/**
 * Unit tests for `RelatedItemsCard`, ported from
 * `@molecule/app-related-items-card-react`'s own suite: the same behavioral
 * assertions, rendered with Solid in jsdom and asserted on the markup the
 * component produces.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Proxy ClassMap echoing each accessed member back as its token (e.g.
// `stack`), so tests can assert which cm.* call was applied without a real
// bond — the same mock the React package's own tests use.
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
// `data-card` element carrying the className it received.
vi.mock('@molecule/app-ui-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Card: (props: { children?: JSX.Element; className?: string; 'data-mol-id'?: string }) => (
    <div data-card="" data-mol-id={props['data-mol-id']} class={props.className}>
      {props.children}
    </div>
  ),
}))

import { RelatedItemsCard } from '../RelatedItemsCard.jsx'
import {
  RelatedItemsCardActions,
  RelatedItemsCardEmpty,
  RelatedItemsCardHeader,
  RelatedItemsCardHeading,
  RelatedItemsCardItem,
  RelatedItemsCardList,
  RelatedItemsCardTitle,
} from '../RelatedItemsCardParts.jsx'

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

/** Render with Solid's browser renderer and dispose after the test. */
function mount(view: () => JSX.Element): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(view, container))
  return container
}

interface Item {
  name: string
}

/** The React tests' item list and renderer. */
const items: Item[] = [{ name: 'Deal A' }, { name: 'Deal B' }]
const renderItem = (item: Item): JSX.Element => <span data-item={item.name}>{item.name}</span>

describe('RelatedItemsCard', () => {
  it('renders the title in an <h3> and each item', () => {
    const container = mount(() => (
      <RelatedItemsCard title="Deals" items={items} renderItem={renderItem} />
    ))
    const markup = container.innerHTML
    expect(markup).toContain('<h3')
    expect(markup).toContain('Deals')
    expect(markup).toContain('data-item="Deal A"')
    expect(markup).toContain('data-item="Deal B"')
  })

  it('renders the icon and headerActions slots', () => {
    const container = mount(() => (
      <RelatedItemsCard
        title="T"
        items={items}
        renderItem={renderItem}
        icon={<span data-icon="" />}
        headerActions={<button data-actions="" />}
      />
    ))
    expect(container.innerHTML).toContain('data-icon=""')
    expect(container.innerHTML).toContain('data-actions=""')
  })

  it('renders the emptyState when items is empty', () => {
    const container = mount(() => (
      <RelatedItemsCard
        title="T"
        items={[]}
        renderItem={renderItem}
        emptyState={<p data-empty="">No related items</p>}
      />
    ))
    expect(container.innerHTML).toContain('data-empty=""')
  })

  it('renders a "View all" link when viewAllHref is supplied', () => {
    const container = mount(() => (
      <RelatedItemsCard title="T" items={items} renderItem={renderItem} viewAllHref="/deals" />
    ))
    expect(container.innerHTML).toContain('href="/deals"')
    expect(container.innerHTML).toContain('View all')
  })

  it('still renders every item row when onItemClick is supplied', () => {
    const container = mount(() => (
      <RelatedItemsCard title="T" items={items} renderItem={renderItem} onItemClick={() => {}} />
    ))
    const markup = container.innerHTML
    expect(markup.match(/<li/g) ?? []).toHaveLength(2)
    expect(markup).toContain('data-item="Deal A"')
    expect(markup).toContain('data-item="Deal B"')
  })

  it('sets data-mol-id and forwards className onto the Card', () => {
    const container = mount(() => (
      <RelatedItemsCard
        title="T"
        items={items}
        renderItem={renderItem}
        dataMolId="ric-x"
        className="ric-cls"
      />
    ))
    expect(container.innerHTML).toContain('data-mol-id="ric-x"')
    expect(container.innerHTML).toContain('ric-cls')
  })

  it('renders children below the legacy related items content', () => {
    const container = mount(() => (
      <RelatedItemsCard title="Deals" items={items} renderItem={renderItem}>
        <div data-footer="">Footer note</div>
      </RelatedItemsCard>
    ))
    expect(container.innerHTML).toContain('Deals')
    expect(container.innerHTML).toContain('data-footer=""')
    expect(container.innerHTML).toContain('Footer note')
  })

  it('renders custom children without legacy title, items, or renderItem props', () => {
    const container = mount(() => (
      <RelatedItemsCard className="custom-ric" dataMolId="ric-custom">
        <div data-custom="">Custom body</div>
      </RelatedItemsCard>
    ))
    expect(container.innerHTML).toContain('custom-ric')
    expect(container.innerHTML).toContain('data-mol-id="ric-custom"')
    expect(container.innerHTML).toContain('Custom body')
    expect(container.innerHTML).not.toContain('<header')
    expect(container.innerHTML).not.toContain('<ul')
  })

  it('composes compound sub-components with className and dataMolId', () => {
    const container = mount(() => (
      <RelatedItemsCard>
        <RelatedItemsCardHeader className="hdr-cls" dataMolId="ric-hdr">
          <RelatedItemsCardHeading className="hdg-cls" dataMolId="ric-hdg">
            <RelatedItemsCardTitle className="ttl-cls" dataMolId="ric-ttl">
              Deals
            </RelatedItemsCardTitle>
          </RelatedItemsCardHeading>
          <RelatedItemsCardActions className="act-cls" dataMolId="ric-act">
            Add
          </RelatedItemsCardActions>
        </RelatedItemsCardHeader>
        <RelatedItemsCardList className="lst-cls" dataMolId="ric-lst">
          <RelatedItemsCardItem className="itm-cls" dataMolId="ric-itm">
            Deal A
          </RelatedItemsCardItem>
        </RelatedItemsCardList>
        <RelatedItemsCardEmpty className="emp-cls" dataMolId="ric-emp">
          None
        </RelatedItemsCardEmpty>
      </RelatedItemsCard>
    ))
    expect(container.innerHTML).toContain('hdr-cls')
    expect(container.innerHTML).toContain('data-mol-id="ric-hdr"')
    expect(container.innerHTML).toContain('hdg-cls')
    expect(container.innerHTML).toContain('data-mol-id="ric-hdg"')
    expect(container.innerHTML).toContain('ttl-cls')
    expect(container.innerHTML).toContain('data-mol-id="ric-ttl"')
    expect(container.innerHTML).toContain('act-cls')
    expect(container.innerHTML).toContain('data-mol-id="ric-act"')
    expect(container.innerHTML).toContain('lst-cls')
    expect(container.innerHTML).toContain('data-mol-id="ric-lst"')
    expect(container.innerHTML).toContain('itm-cls')
    expect(container.innerHTML).toContain('data-mol-id="ric-itm"')
    expect(container.innerHTML).toContain('emp-cls')
    expect(container.innerHTML).toContain('data-mol-id="ric-emp"')
  })
})
