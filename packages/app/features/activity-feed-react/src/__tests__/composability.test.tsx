/**
 * Composability of `ActivityFeed`, `ActivityFeedGroup`, and `ActivityFeedItem`:
 * `children` rendering and `className` merging. The same tests run against
 * every framework's port (`check-framework-conformance` holds the titles equal).
 *
 * @module
 */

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

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Avatar: ({ src }: { src?: string }) => createElement('img', { 'data-avatar': src ?? '' }),
}))

const { ActivityFeed } = await import('../ActivityFeed.js')
const { ActivityFeedGroup } = await import('../ActivityFeedGroup.js')
const { ActivityFeedItem } = await import('../ActivityFeedItem.js')
import type { ActivityFeedItemData } from '../types.js'

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

const item = (id: string): ActivityFeedItemData => ({
  id,
  actor: `actor-${id}`,
  verb: `verb-${id}`,
  timestamp: `ts-${id}`,
})

const EXTRA = '<span data-mol-id="af-extra">extra</span>'

const rootClasses = (markup: string): string[] => {
  const match = /\bclass="([^"]*)"/.exec(markup)
  return match?.[1] ? match[1].split(/\s+/).filter(Boolean) : []
}

describe('ActivityFeed composability', () => {
  it('renders ActivityFeed children inside the feed after the items and footer', () => {
    const plain = html(
      createElement(ActivityFeed, {
        items: [item('a')],
        footer: createElement('div', { 'data-footer': '' }, 'Load more'),
      }),
    )
    const composed = html(
      createElement(
        ActivityFeed,
        {
          items: [item('a')],
          footer: createElement('div', { 'data-footer': '' }, 'Load more'),
        },
        createElement('span', { 'data-mol-id': 'af-extra' }, 'extra'),
      ),
    )
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('renders ActivityFeed children right after emptyState when empty', () => {
    const plain = html(
      createElement(ActivityFeed, {
        items: [],
        emptyState: createElement('p', { 'data-empty': '' }, 'Nothing yet'),
      }),
    )
    const composed = html(
      createElement(
        ActivityFeed,
        {
          items: [],
          emptyState: createElement('p', { 'data-empty': '' }, 'Nothing yet'),
        },
        createElement('span', { 'data-mol-id': 'af-extra' }, 'extra'),
      ),
    )
    expect(composed).toBe(`${plain}${EXTRA}`)
  })

  it('merges ActivityFeed className onto the root element', () => {
    const plain = rootClasses(html(createElement(ActivityFeed, { items: [item('a')] })))
    const merged = rootClasses(
      html(createElement(ActivityFeed, { items: [item('a')], className: 'parity-cls' })),
    )
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })

  it('renders ActivityFeedGroup children inside the section after the rows', () => {
    const plain = html(createElement(ActivityFeedGroup, { heading: 'Today', items: [item('a')] }))
    const composed = html(
      createElement(
        ActivityFeedGroup,
        { heading: 'Today', items: [item('a')] },
        createElement('span', { 'data-mol-id': 'af-extra' }, 'extra'),
      ),
    )
    expect(composed).toBe(plain.replace(/<\/section>$/, `${EXTRA}</section>`))
  })

  it('merges ActivityFeedGroup className onto the root element', () => {
    const plain = rootClasses(
      html(createElement(ActivityFeedGroup, { heading: 'Today', items: [item('a')] })),
    )
    const merged = rootClasses(
      html(
        createElement(ActivityFeedGroup, {
          heading: 'Today',
          items: [item('a')],
          className: 'parity-cls',
        }),
      ),
    )
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })

  it('renders ActivityFeedItem children inside the row after the body column', () => {
    const plain = html(createElement(ActivityFeedItem, { item: item('a') }))
    const composed = html(
      createElement(
        ActivityFeedItem,
        { item: item('a') },
        createElement('span', { 'data-mol-id': 'af-extra' }, 'extra'),
      ),
    )
    expect(composed).toBe(plain.replace(/<\/article>$/, `${EXTRA}</article>`))
  })

  it('merges ActivityFeedItem className onto the root element', () => {
    const plain = rootClasses(html(createElement(ActivityFeedItem, { item: item('a') })))
    const merged = rootClasses(
      html(createElement(ActivityFeedItem, { item: item('a'), className: 'parity-cls' })),
    )
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})
