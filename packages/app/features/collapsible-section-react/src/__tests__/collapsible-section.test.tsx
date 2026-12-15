import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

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

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

const {
  CollapsibleSection,
  CollapsibleSectionActions,
  CollapsibleSectionBody,
  CollapsibleSectionHeader,
  CollapsibleSectionTitle,
  ShowMore,
} = await import('../index.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

describe('CollapsibleSection', () => {
  it('renders the title and starts collapsed', () => {
    const markup = html(
      createElement(CollapsibleSection, {
        title: 'Key concepts',
        children: createElement('p', { 'data-body': '' }, 'hidden body'),
      }),
    )
    expect(markup).toContain('Key concepts')
    expect(markup).toContain('aria-expanded="false"')
    expect(markup).not.toContain('data-body=""')
  })

  it('renders the body when defaultExpanded is true', () => {
    const markup = html(
      createElement(CollapsibleSection, {
        title: 'T',
        defaultExpanded: true,
        children: createElement('p', { 'data-body': '' }),
      }),
    )
    expect(markup).toContain('aria-expanded="true"')
    expect(markup).toContain('data-body=""')
  })

  it('respects the controlled expanded prop', () => {
    const markup = html(
      createElement(CollapsibleSection, {
        title: 'T',
        expanded: true,
        children: createElement('p', { 'data-body': '' }),
      }),
    )
    expect(markup).toContain('data-body=""')
  })

  it('renders the badge and actions slots', () => {
    const markup = html(
      createElement(CollapsibleSection, {
        title: 'T',
        children: null,
        badge: createElement('span', { 'data-badge': '' }),
        actions: createElement('span', { 'data-actions': '' }),
      }),
    )
    expect(markup).toContain('data-badge=""')
    expect(markup).toContain('data-actions=""')
    // Toggle button fills the header up to actions; actions refuse to shrink.
    expect(markup).toContain('flex1')
    expect(markup).toContain('cursorPointer')
    expect(markup).toContain('text-align:left')
    expect(markup).toContain('shrink0')
  })

  it('renders the heading at the requested level', () => {
    const markup = html(createElement(CollapsibleSection, { title: 'T', children: null, level: 2 }))
    expect(markup).toContain('<h2')
  })

  it('forwards className', () => {
    const markup = html(
      createElement(CollapsibleSection, { title: 'T', children: null, className: 'cs-cls' }),
    )
    expect(markup).toContain('cs-cls')
  })

  it('suppresses the default indicator when indicator is null and renders a custom indicator node', () => {
    const none = html(
      createElement(CollapsibleSection, { title: 'T', children: null, indicator: null }),
    )
    expect(none).not.toContain('▸')
    expect(none).not.toContain('▾')

    const custom = html(
      createElement(CollapsibleSection, {
        title: 'T',
        children: null,
        indicator: createElement('span', { 'data-ind': '' }, '+'),
      }),
    )
    expect(custom).toContain('data-ind=""')
    expect(custom).toContain('+')
    expect(custom).not.toContain('▸')
  })

  it('renders a custom indicator via renderIndicator with the current expanded state', () => {
    const renderIndicator = (expanded: boolean) =>
      createElement(
        'span',
        { 'data-custom-ind': expanded ? 'open' : 'closed' },
        expanded ? '-' : '+',
      )
    const collapsed = html(
      createElement(CollapsibleSection, {
        title: 'T',
        children: null,
        expanded: false,
        renderIndicator,
      }),
    )
    expect(collapsed).toContain('data-custom-ind="closed"')
    expect(collapsed).not.toContain('▸')

    const expanded = html(
      createElement(CollapsibleSection, {
        title: 'T',
        children: null,
        expanded: true,
        renderIndicator,
      }),
    )
    expect(expanded).toContain('data-custom-ind="open"')
    expect(expanded).not.toContain('▾')
  })

  it('keeps children mounted with the hidden attribute when keepMounted is true', () => {
    const collapsed = html(
      createElement(CollapsibleSection, {
        title: 'T',
        keepMounted: true,
        children: createElement('p', { 'data-body': '' }, 'kept body'),
      }),
    )
    expect(collapsed).toContain('data-body=""')
    expect(collapsed).toContain('kept body')
    expect(collapsed).toContain('<div hidden="">')

    const expanded = html(
      createElement(CollapsibleSection, {
        title: 'T',
        keepMounted: true,
        expanded: true,
        children: createElement('p', { 'data-body': '' }, 'kept body'),
      }),
    )
    expect(expanded).toContain('data-body=""')
    expect(expanded).not.toContain('hidden=""')
  })

  it('composes children directly when legacy header props are omitted', () => {
    const markup = html(
      createElement(
        CollapsibleSection,
        { className: 'custom-sec' },
        createElement('p', { 'data-composed': '' }, 'Direct child'),
      ),
    )
    expect(markup).toContain('custom-sec')
    expect(markup).toContain('Direct child')
    expect(markup).not.toContain('<button')
  })

  it('renders compound sub-components CollapsibleSectionHeader, CollapsibleSectionTitle, CollapsibleSectionActions, and CollapsibleSectionBody', () => {
    const markup = html(
      createElement(
        CollapsibleSection,
        { className: 'root-cls' },
        createElement(
          CollapsibleSectionHeader,
          { className: 'hdr-cls', dataMolId: 'hdr-id' },
          createElement(
            CollapsibleSectionTitle,
            { className: 'ttl-cls', dataMolId: 'ttl-id' },
            'Title',
          ),
          createElement(
            CollapsibleSectionActions,
            { className: 'act-cls', dataMolId: 'act-id' },
            'Act',
          ),
        ),
        createElement(
          CollapsibleSectionBody,
          { className: 'body-cls', dataMolId: 'body-id' },
          'Body',
        ),
      ),
    )
    expect(markup).toContain('hdr-cls')
    expect(markup).toContain('data-mol-id="hdr-id"')
    expect(markup).toContain('ttl-cls')
    expect(markup).toContain('data-mol-id="ttl-id"')
    expect(markup).toContain('Title')
    expect(markup).toContain('act-cls')
    expect(markup).toContain('data-mol-id="act-id"')
    expect(markup).toContain('Act')
    expect(markup).toContain('body-cls')
    expect(markup).toContain('data-mol-id="body-id"')
    expect(markup).toContain('Body')
  })
})

describe('ShowMore', () => {
  const items = (n: number): ReturnType<typeof createElement>[] =>
    Array.from({ length: n }, (_, i) => createElement('div', { 'data-item': i }, `item-${i}`))

  it('renders only the initialCount items by default', () => {
    const markup = html(createElement(ShowMore, { children: items(5), initialCount: 3 }))
    expect(markup).toContain('item-0')
    expect(markup).toContain('item-2')
    expect(markup).not.toContain('item-3')
  })

  it('renders a "Show N more" toggle when there are extra items', () => {
    const markup = html(createElement(ShowMore, { children: items(5), initialCount: 3 }))
    expect(markup).toContain('Show 2 more')
  })

  it('renders no toggle when all items fit within initialCount', () => {
    const markup = html(createElement(ShowMore, { children: items(2), initialCount: 3 }))
    expect(markup).not.toContain('Show')
  })

  it('forwards className', () => {
    const markup = html(createElement(ShowMore, { children: items(1), className: 'sm-cls' }))
    expect(markup).toContain('sm-cls')
  })
})
