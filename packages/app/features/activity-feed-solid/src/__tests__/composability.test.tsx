// @vitest-environment jsdom
/**
 * Composability of `ActivityFeed`, `ActivityFeedGroup`, and `ActivityFeedItem`:
 * `children` rendering and `className` merging.
 * Port of `@molecule/app-activity-feed-react/src/__tests__/composability.test.tsx`.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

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

vi.mock('@molecule/app-ui-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Avatar: (props: { src?: string }) => <img data-avatar={props.src ?? ''} />,
}))

const { ActivityFeed } = await import('../ActivityFeed.jsx')
const { ActivityFeedGroup } = await import('../ActivityFeedGroup.jsx')
const { ActivityFeedItem } = await import('../ActivityFeedItem.jsx')
import type { ActivityFeedItemData } from '../types.js'

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

const html = (view: () => JSX.Element): string => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(view, container))
  return container.innerHTML
}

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
    const plain = html(() => (
      <ActivityFeed items={[item('a')]} footer={<div data-footer="">Load more</div>} />
    ))
    const composed = html(() => (
      <ActivityFeed items={[item('a')]} footer={<div data-footer="">Load more</div>}>
        <span data-mol-id="af-extra">extra</span>
      </ActivityFeed>
    ))
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('renders ActivityFeed children right after emptyState when empty', () => {
    const plain = html(() => (
      <ActivityFeed items={[]} emptyState={<p data-empty="">Nothing yet</p>} />
    ))
    const composed = html(() => (
      <ActivityFeed items={[]} emptyState={<p data-empty="">Nothing yet</p>}>
        <span data-mol-id="af-extra">extra</span>
      </ActivityFeed>
    ))
    expect(composed).toBe(`${plain}${EXTRA}`)
  })

  it('merges ActivityFeed className onto the root element', () => {
    const plain = rootClasses(html(() => <ActivityFeed items={[item('a')]} />))
    const merged = rootClasses(
      html(() => <ActivityFeed items={[item('a')]} className="parity-cls" />),
    )
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })

  it('renders ActivityFeedGroup children inside the section after the rows', () => {
    const plain = html(() => <ActivityFeedGroup heading="Today" items={[item('a')]} />)
    const composed = html(() => (
      <ActivityFeedGroup heading="Today" items={[item('a')]}>
        <span data-mol-id="af-extra">extra</span>
      </ActivityFeedGroup>
    ))
    expect(composed).toBe(plain.replace(/<\/section>$/, `${EXTRA}</section>`))
  })

  it('merges ActivityFeedGroup className onto the root element', () => {
    const plain = rootClasses(html(() => <ActivityFeedGroup heading="Today" items={[item('a')]} />))
    const merged = rootClasses(
      html(() => <ActivityFeedGroup heading="Today" items={[item('a')]} className="parity-cls" />),
    )
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })

  it('renders ActivityFeedItem children inside the row after the body column', () => {
    const plain = html(() => <ActivityFeedItem item={item('a')} />)
    const composed = html(() => (
      <ActivityFeedItem item={item('a')}>
        <span data-mol-id="af-extra">extra</span>
      </ActivityFeedItem>
    ))
    expect(composed).toBe(plain.replace(/<\/article>$/, `${EXTRA}</article>`))
  })

  it('merges ActivityFeedItem className onto the root element', () => {
    const plain = rootClasses(html(() => <ActivityFeedItem item={item('a')} />))
    const merged = rootClasses(
      html(() => <ActivityFeedItem item={item('a')} className="parity-cls" />),
    )
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})
