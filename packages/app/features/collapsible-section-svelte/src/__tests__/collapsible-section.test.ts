// @vitest-environment jsdom
/**
 * Unit tests for `CollapsibleSection` and `ShowMore`, ported from
 * `@molecule/app-collapsible-section-react`'s own suite: the same behavioral
 * assertions, rendered with a real mount (jsdom), the bonded ClassMap and the
 * bonded i18n provider.
 *
 * @module
 */
import '@molecule/app-framework-conformance/ui/setup'
import { createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
import { afterEach, describe, expect, it } from 'vitest'

import CollapsibleSection from '../CollapsibleSection.svelte'
import CollapsibleSectionActions from '../CollapsibleSectionActions.svelte'
import CollapsibleSectionBody from '../CollapsibleSectionBody.svelte'
import CollapsibleSectionHeader from '../CollapsibleSectionHeader.svelte'
import CollapsibleSectionTitle from '../CollapsibleSectionTitle.svelte'
import ShowMore from '../ShowMore.svelte'
import ShowMoreList from './ShowMoreList.svelte'

/** A snippet rendering the given markup, the way a caller fills a slot. */
const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

/** The instances mounted during one test, unmounted in `afterEach`. */
const mounted: ReturnType<typeof mount>[] = []

/** Renders a component with the given props, returning the host markup. */
const render = (component: never, props: Record<string, unknown>): string => {
  const target = document.createElement('div')
  document.body.appendChild(target)
  mounted.push(mount(component, { target, props }))
  flushSync()
  return target.innerHTML
}

/** The body marker the React tests render as a `<p data-body>` child. */
const body = (): Snippet => raw('<p data-body="">hidden body</p>')

/** `initialCount` items, each marked with its index — the React tests' `<div data-item>`. */
const items = (count: number): Snippet =>
  raw(
    Array.from(
      { length: count },
      (_value, index) => `<div data-item="${index}">item-${index}</div>`,
    ).join(''),
  )

afterEach(async () => {
  for (const instance of mounted.splice(0)) await unmount(instance)
  document.body.innerHTML = ''
})

describe('CollapsibleSection', () => {
  it('renders the title and starts collapsed', () => {
    const markup = render(CollapsibleSection as never, { title: 'Key concepts', children: body() })
    expect(markup).toContain('Key concepts')
    expect(markup).toContain('aria-expanded="false"')
    expect(markup).not.toContain('data-body=""')
  })

  it('renders the body when defaultExpanded is true', () => {
    const markup = render(CollapsibleSection as never, {
      title: 'T',
      defaultExpanded: true,
      children: body(),
    })
    expect(markup).toContain('aria-expanded="true"')
    expect(markup).toContain('data-body=""')
  })

  it('respects the controlled expanded prop', () => {
    const markup = render(CollapsibleSection as never, {
      title: 'T',
      expanded: true,
      children: body(),
    })
    expect(markup).toContain('data-body=""')
  })

  it('renders the badge and actions slots', () => {
    const markup = render(CollapsibleSection as never, {
      title: 'T',
      badge: raw('<span data-badge=""></span>'),
      actions: raw('<span data-actions=""></span>'),
    })
    expect(markup).toContain('data-badge=""')
    expect(markup).toContain('data-actions=""')
  })

  it('renders the heading at the requested level', () => {
    const markup = render(CollapsibleSection as never, { title: 'T', level: 2 })
    expect(markup).toContain('<h2')
  })

  it('forwards className', () => {
    const markup = render(CollapsibleSection as never, { title: 'T', className: 'cs-cls' })
    expect(markup).toContain('cs-cls')
  })

  it('suppresses the default indicator when indicator is null and renders a custom indicator node', () => {
    const none = render(CollapsibleSection as never, { title: 'T', indicator: null })
    expect(none).not.toContain('▸')
    expect(none).not.toContain('▾')

    const custom = render(CollapsibleSection as never, {
      title: 'T',
      indicator: raw('<span data-ind="">+</span>'),
    })
    expect(custom).toContain('data-ind=""')
    expect(custom).toContain('+')
    expect(custom).not.toContain('▸')
  })

  it('renders a custom indicator via renderIndicator with the current expanded state', () => {
    const renderIndicator = createRawSnippet<[boolean]>((getExpanded) => ({
      render: () =>
        `<span data-custom-ind="${getExpanded() ? 'open' : 'closed'}">${getExpanded() ? '-' : '+'}</span>`,
    }))
    const collapsed = render(CollapsibleSection as never, {
      title: 'T',
      expanded: false,
      renderIndicator,
    })
    expect(collapsed).toContain('data-custom-ind="closed"')
    expect(collapsed).not.toContain('▸')

    const expanded = render(CollapsibleSection as never, {
      title: 'T',
      expanded: true,
      renderIndicator,
    })
    expect(expanded).toContain('data-custom-ind="open"')
    expect(expanded).not.toContain('▾')
  })

  it('keeps children mounted with the hidden attribute when keepMounted is true', () => {
    const collapsed = render(CollapsibleSection as never, {
      title: 'T',
      keepMounted: true,
      children: raw('<p data-body="">kept body</p>'),
    })
    expect(collapsed).toContain('data-body=""')
    expect(collapsed).toContain('kept body')
    expect(collapsed).toContain('<div hidden="">')

    const expanded = render(CollapsibleSection as never, {
      title: 'T',
      keepMounted: true,
      expanded: true,
      children: raw('<p data-body="">kept body</p>'),
    })
    expect(expanded).toContain('data-body=""')
    expect(expanded).not.toContain('hidden=""')
  })

  it('composes children directly when legacy header props are omitted', () => {
    const markup = render(CollapsibleSection as never, {
      className: 'custom-sec',
      children: raw('<p data-composed="">Direct child</p>'),
    })
    expect(markup).toContain('custom-sec')
    expect(markup).toContain('Direct child')
    expect(markup).not.toContain('<button')
  })

  it('renders compound sub-components CollapsibleSectionHeader, CollapsibleSectionTitle, CollapsibleSectionActions, and CollapsibleSectionBody', () => {
    const hdr = render(CollapsibleSectionHeader as never, {
      className: 'hdr-cls',
      dataMolId: 'hdr-id',
      children: 'Header',
    })
    expect(hdr).toContain('hdr-cls')
    expect(hdr).toContain('data-mol-id="hdr-id"')

    const ttl = render(CollapsibleSectionTitle as never, {
      className: 'ttl-cls',
      dataMolId: 'ttl-id',
      children: 'Title',
    })
    expect(ttl).toContain('ttl-cls')
    expect(ttl).toContain('data-mol-id="ttl-id"')
    expect(ttl).toContain('Title')

    const act = render(CollapsibleSectionActions as never, {
      className: 'act-cls',
      dataMolId: 'act-id',
      children: 'Act',
    })
    expect(act).toContain('act-cls')
    expect(act).toContain('data-mol-id="act-id"')
    expect(act).toContain('Act')

    const bdy = render(CollapsibleSectionBody as never, {
      className: 'body-cls',
      dataMolId: 'body-id',
      children: 'Body',
    })
    expect(bdy).toContain('body-cls')
    expect(bdy).toContain('data-mol-id="body-id"')
    expect(bdy).toContain('Body')
  })
})

describe('ShowMore', () => {
  it('renders only the initialCount items by default', () => {
    const markup = render(ShowMoreList as never, { count: 5, initialCount: 3 })
    expect(markup).toContain('item-0')
    expect(markup).toContain('item-2')
    expect(markup).not.toContain('item-3')
  })

  it('renders a "Show N more" toggle when there are extra items', () => {
    const markup = render(ShowMoreList as never, { count: 5, initialCount: 3 })
    expect(markup).toContain('Show 2 more')
  })

  it('renders no toggle when all items fit within initialCount', () => {
    const markup = render(ShowMoreList as never, { count: 2, initialCount: 3 })
    expect(markup).not.toContain('Show')
  })

  it('forwards className', () => {
    const markup = render(ShowMore as never, {
      className: 'sm-cls',
      items: [0],
      children: items(1),
    })
    expect(markup).toContain('sm-cls')
  })

  it('shows a newly inserted item and keeps the order after a removal', async () => {
    // Regression: the port measured the nodes a `children` snippet had already
    // rendered and then detached/restored them, so a list changed by the caller
    // lost the inserted item and came back out of order. The component now
    // slices `items` and renders every entry itself.
    const target = document.createElement('div')
    document.body.appendChild(target)
    const instance = mount(ShowMoreList, {
      target,
      props: { count: 5, initialCount: 3 },
    }) as unknown as { setItems(next: number[]): void }
    flushSync()

    instance.setItems([0, 9, 1, 2, 3, 4])
    flushSync()
    let markup = target.innerHTML
    expect(markup).toContain('item-9')
    expect(markup).toContain('Show 3 more')
    expect(markup).not.toContain('item-2')

    // Every item inline after a removal, in the caller's order.
    ;(target.querySelector('button') as HTMLButtonElement).click()
    flushSync()
    instance.setItems([0, 9, 2, 3, 4])
    flushSync()
    markup = target.innerHTML
    expect(markup).toContain('Show less')
    const order = ['item-0', 'item-9', 'item-2', 'item-3', 'item-4'].map((text) =>
      markup.indexOf(text),
    )
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(markup).not.toContain('item-1')

    await unmount(instance as never)
    target.remove()
  })
})
