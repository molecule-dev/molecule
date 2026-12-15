// @vitest-environment jsdom
/**
 * Composability of `ActivityFeed`, `ActivityFeedGroup`, and `ActivityFeedItem`:
 * `children` rendering and `className` merging.
 * Port of `@molecule/app-activity-feed-react/src/__tests__/composability.test.tsx`.
 *
 * @module
 */

import '@angular/compiler'
import {
  type ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  type ComponentRef,
  createComponent,
  provideZonelessChangeDetection,
  type Type,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { provideDomPlacement } from '@molecule/app-angular'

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

vi.mock('@molecule/app-ui-angular', async (importOriginal) => {
  const { Component: Comp } = await import('@angular/core')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    Avatar: Comp({
      changeDetection: ChangeDetectionStrategy.Eager,
      selector: 'div[mol-avatar]',
      standalone: true,
      inputs: ['src', 'alt', 'name', 'size'],
      template: '',
      host: { '[attr.data-avatar]': 'src ?? ""' },
    })(
      class MockAvatar {
        src?: string
        alt?: string
        name?: string
        size?: unknown
      },
    ),
  }
})

const { ActivityFeed } = await import('../activity-feed.component.js')
const { ActivityFeedGroup } = await import('../activity-feed-group.component.js')
const { ActivityFeedItem } = await import('../activity-feed-item.component.js')
import type { ActivityFeedItemData } from '../types.js'

let hostCounter = 0
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.innerHTML = ''
})

const stripComments = (markup: string): string => markup.replace(/<!--[\s\S]*?-->/g, '')

async function renderMarkup(
  template: string,
  component: Type<unknown>,
  props: Record<string, unknown> = {},
): Promise<string> {
  const Host = Component({
    selector: `mol-af-comp-host-${hostCounter++}`,
    standalone: true,
    imports: [component],
    changeDetection: ChangeDetectionStrategy.Eager,
    template,
  })(
    class SpecHost {
      p: Record<string, unknown> = props
    },
  )
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection(), provideDomPlacement()],
  })
  const ref: ComponentRef<{ p: Record<string, unknown> }> = createComponent(Host, {
    environmentInjector: appRef.injector,
  })
  const host = ref.location.nativeElement as HTMLElement
  document.body.appendChild(host)
  appRef.attachView(ref.hostView)
  appRef.tick()
  const markup = stripComments(host.innerHTML)
  cleanups.push(() => {
    appRef.destroy()
    host.remove()
  })
  return markup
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
  it('renders ActivityFeed children inside the feed after the items and footer', async () => {
    const plain = await renderMarkup(
      `<mol-activity-feed [items]="p['items']"><div slot="footer" data-footer="">Load more</div></mol-activity-feed>`,
      ActivityFeed,
      { items: [item('a')] },
    )
    const composed = await renderMarkup(
      `<mol-activity-feed [items]="p['items']"><div slot="footer" data-footer="">Load more</div>${EXTRA}</mol-activity-feed>`,
      ActivityFeed,
      { items: [item('a')] },
    )
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('renders ActivityFeed children right after emptyState when empty', async () => {
    const plain = await renderMarkup(
      `<mol-activity-feed [items]="p['items']"><p slot="emptyState" data-empty="">Nothing yet</p></mol-activity-feed>`,
      ActivityFeed,
      { items: [] },
    )
    const composed = await renderMarkup(
      `<mol-activity-feed [items]="p['items']"><p slot="emptyState" data-empty="">Nothing yet</p>${EXTRA}</mol-activity-feed>`,
      ActivityFeed,
      { items: [] },
    )
    expect(composed).toBe(`${plain}${EXTRA}`)
  })

  it('merges ActivityFeed className onto the root element', async () => {
    const plain = rootClasses(
      await renderMarkup(
        `<mol-activity-feed [items]="p['items']"></mol-activity-feed>`,
        ActivityFeed,
        {
          items: [item('a')],
        },
      ),
    )
    const merged = rootClasses(
      await renderMarkup(
        `<mol-activity-feed [items]="p['items']" [className]="p['className']"></mol-activity-feed>`,
        ActivityFeed,
        { items: [item('a')], className: 'parity-cls' },
      ),
    )
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect([...merged].sort()).toEqual([...plain, 'parity-cls'].sort())
  })

  it('renders ActivityFeedGroup children inside the section after the rows', async () => {
    const plain = await renderMarkup(
      `<section mol-activity-feed-group [heading]="p['heading']" [items]="p['items']"></section>`,
      ActivityFeedGroup,
      { heading: 'Today', items: [item('a')] },
    )
    const composed = await renderMarkup(
      `<section mol-activity-feed-group [heading]="p['heading']" [items]="p['items']">${EXTRA}</section>`,
      ActivityFeedGroup,
      { heading: 'Today', items: [item('a')] },
    )
    expect(composed).toBe(plain.replace(/<\/section>$/, `${EXTRA}</section>`))
  })

  it('merges ActivityFeedGroup className onto the root element', async () => {
    const plain = rootClasses(
      await renderMarkup(
        `<section mol-activity-feed-group [heading]="p['heading']" [items]="p['items']"></section>`,
        ActivityFeedGroup,
        { heading: 'Today', items: [item('a')] },
      ),
    )
    const merged = rootClasses(
      await renderMarkup(
        `<section mol-activity-feed-group [heading]="p['heading']" [items]="p['items']" [className]="p['className']"></section>`,
        ActivityFeedGroup,
        { heading: 'Today', items: [item('a')], className: 'parity-cls' },
      ),
    )
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect([...merged].sort()).toEqual([...plain, 'parity-cls'].sort())
  })

  it('renders ActivityFeedItem children inside the row after the body column', async () => {
    const plain = await renderMarkup(
      `<article mol-activity-feed-item [item]="p['item']"></article>`,
      ActivityFeedItem,
      { item: item('a') },
    )
    const composed = await renderMarkup(
      `<article mol-activity-feed-item [item]="p['item']">${EXTRA}</article>`,
      ActivityFeedItem,
      { item: item('a') },
    )
    expect(composed).toBe(plain.replace(/<\/article>$/, `${EXTRA}</article>`))
  })

  it('merges ActivityFeedItem className onto the root element', async () => {
    const plain = rootClasses(
      await renderMarkup(
        `<article mol-activity-feed-item [item]="p['item']"></article>`,
        ActivityFeedItem,
        { item: item('a') },
      ),
    )
    const merged = rootClasses(
      await renderMarkup(
        `<article mol-activity-feed-item [item]="p['item']" [className]="p['className']"></article>`,
        ActivityFeedItem,
        { item: item('a'), className: 'parity-cls' },
      ),
    )
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect([...merged].sort()).toEqual([...plain, 'parity-cls'].sort())
  })
})
