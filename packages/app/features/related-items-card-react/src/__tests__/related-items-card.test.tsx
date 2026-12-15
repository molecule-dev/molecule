import type { ReactElement, ReactNode } from 'react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_t, prop): (...args: unknown[]) => string {
        if (prop === 'cn') {
          return (...cls: unknown[]) =>
            cls
              .flat(Infinity)
              .map((c) => (typeof c === 'function' ? c() : c))
              .filter((c) => typeof c === 'string' && c.length > 0)
              .join(' ')
        }
        const token = String(prop)
        // Callable for method-style props, and stringifies to the token so
        // bare `className={cm.cursorPointer}` usage stays inspectable.
        const fn = (..._args: unknown[]): string => token
        fn.toString = (): string => token
        return fn
      },
    }
    return new Proxy({}, handler)
  },
}))

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Card: ({
    children,
    className,
    ['data-mol-id']: molId,
  }: {
    children?: ReactNode
    className?: string
    'data-mol-id'?: string
  }) => createElement('div', { 'data-card': '', 'data-mol-id': molId, className }, children),
}))

// The "View all" link is the element `Link`, whose anchor is `@molecule/app-react/link` and renders only
// inside a mounted router. This file mounts none, so the anchor is drawn plain with what the
// element passes it; the conformance golden test renders the real one.
vi.mock('@molecule/app-react/link', async (importOriginal) => {
  const { createElement } = await import('react')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    Link: ({
      to,
      children,
      ...anchor
    }: {
      to: string
      children?: ReactNode
    } & Record<string, unknown>) => createElement('a', { ...anchor, href: to }, children),
  }
})

const { RelatedItemsCard } = await import('../RelatedItemsCard.js')
const {
  RelatedItemsCardActions,
  RelatedItemsCardEmpty,
  RelatedItemsCardHeader,
  RelatedItemsCardHeading,
  RelatedItemsCardItem,
  RelatedItemsCardList,
  RelatedItemsCardTitle,
} = await import('../RelatedItemsCardParts.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

const items = [{ name: 'Deal A' }, { name: 'Deal B' }]
const renderItem = (it: { name: string }): ReactElement =>
  createElement('span', { 'data-item': it.name }, it.name)

describe('RelatedItemsCard', () => {
  it('renders the title in an <h3> and each item', () => {
    const markup = html(
      createElement(RelatedItemsCard<{ name: string }>, { title: 'Deals', items, renderItem }),
    )
    expect(markup).toContain('<h3')
    expect(markup).toContain('Deals')
    expect(markup).toContain('data-item="Deal A"')
    expect(markup).toContain('data-item="Deal B"')
  })

  it('renders the icon and headerActions slots', () => {
    const markup = html(
      createElement(RelatedItemsCard<{ name: string }>, {
        title: 'T',
        items,
        renderItem,
        icon: createElement('span', { 'data-icon': '' }),
        headerActions: createElement('button', { 'data-actions': '' }),
      }),
    )
    expect(markup).toContain('data-icon=""')
    expect(markup).toContain('data-actions=""')
  })

  it('renders the emptyState when items is empty', () => {
    const markup = html(
      createElement(RelatedItemsCard<{ name: string }>, {
        title: 'T',
        items: [],
        renderItem,
        emptyState: createElement('p', { 'data-empty': '' }, 'No related items'),
      }),
    )
    expect(markup).toContain('data-empty=""')
  })

  it('renders a "View all" link when viewAllHref is supplied', () => {
    const markup = html(
      createElement(RelatedItemsCard<{ name: string }>, {
        title: 'T',
        items,
        renderItem,
        viewAllHref: '/deals',
      }),
    )
    expect(markup).toContain('href="/deals"')
    expect(markup).toContain('View all')
  })

  it('still renders every item row when onItemClick is supplied', () => {
    // onItemClick attaches an onclick handler (and a cursor-pointer class) to
    // each <li> — both are non-SSR-observable, so this asserts the list still
    // renders intact rather than the handler itself.
    const markup = html(
      createElement(RelatedItemsCard<{ name: string }>, {
        title: 'T',
        items,
        renderItem,
        onItemClick: () => {},
      }),
    )
    expect(markup.match(/<li/g) ?? []).toHaveLength(2)
    expect(markup).toContain('data-item="Deal A"')
    expect(markup).toContain('data-item="Deal B"')
  })

  it('sets data-mol-id and forwards className onto the Card', () => {
    const markup = html(
      createElement(RelatedItemsCard<{ name: string }>, {
        title: 'T',
        items,
        renderItem,
        dataMolId: 'ric-x',
        className: 'ric-cls',
      }),
    )
    expect(markup).toContain('data-mol-id="ric-x"')
    expect(markup).toContain('ric-cls')
  })

  it('renders children below the legacy related items content', () => {
    const markup = html(
      createElement(
        RelatedItemsCard<{ name: string }>,
        { title: 'Deals', items, renderItem },
        createElement('div', { 'data-footer': '' }, 'Footer note'),
      ),
    )
    expect(markup).toContain('Deals')
    expect(markup).toContain('data-footer=""')
    expect(markup).toContain('Footer note')
  })

  it('renders custom children without legacy title, items, or renderItem props', () => {
    const markup = html(
      createElement(
        RelatedItemsCard,
        { className: 'custom-ric', dataMolId: 'ric-custom' },
        createElement('div', { 'data-custom': '' }, 'Custom body'),
      ),
    )
    expect(markup).toContain('custom-ric')
    expect(markup).toContain('data-mol-id="ric-custom"')
    expect(markup).toContain('Custom body')
    expect(markup).not.toContain('<header')
    expect(markup).not.toContain('<ul')
  })

  it('composes compound sub-components with className and dataMolId', () => {
    const markup = html(
      createElement(
        RelatedItemsCard,
        null,
        createElement(
          RelatedItemsCardHeader,
          { className: 'hdr-cls', dataMolId: 'ric-hdr' },
          createElement(
            RelatedItemsCardHeading,
            { className: 'hdg-cls', dataMolId: 'ric-hdg' },
            createElement(
              RelatedItemsCardTitle,
              { className: 'ttl-cls', dataMolId: 'ric-ttl' },
              'Deals',
            ),
          ),
          createElement(
            RelatedItemsCardActions,
            { className: 'act-cls', dataMolId: 'ric-act' },
            'Add',
          ),
        ),
        createElement(
          RelatedItemsCardList,
          { className: 'lst-cls', dataMolId: 'ric-lst' },
          createElement(
            RelatedItemsCardItem,
            { className: 'itm-cls', dataMolId: 'ric-itm' },
            'Deal A',
          ),
        ),
        createElement(
          RelatedItemsCardEmpty,
          { className: 'emp-cls', dataMolId: 'ric-emp' },
          'None',
        ),
      ),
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
