// @vitest-environment jsdom
/**
 * Unit tests for `WikiPageHeader`, ported from
 * `@molecule/app-wiki-page-header-react`'s own suite: the same behavioral
 * assertions, rendered with a real mount (jsdom) and the bonded ClassMap.
 */
import '@molecule/app-framework-conformance/ui/setup'
import { createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
import { describe, expect, it } from 'vitest'

import {
  WikiPageHeader,
  WikiPageHeaderActions,
  WikiPageHeaderMain,
  WikiPageHeaderMeta,
  WikiPageHeaderTags,
  WikiPageHeaderTitle,
} from '../index.js'
import type { WikiPageHeaderProps } from '../types.js'

/** A snippet rendering the given markup, the way a caller fills a slot. */
const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

const renderComponent = <P extends Record<string, unknown>>(
  component: Parameters<typeof mount>[0],
  props: P,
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

/** Renders a `WikiPageHeader` with the given props, returning the host markup. */
const render = (props: WikiPageHeaderProps): string =>
  renderComponent(WikiPageHeader, props as Record<string, unknown>)

describe('WikiPageHeader', () => {
  it('renders the title inside an <h1>', () => {
    const markup = render({ title: 'Getting Started' })
    expect(markup).toContain('<h1')
    expect(markup).toContain('Getting Started')
  })

  it('renders the breadcrumb slot', () => {
    expect(render({ title: 'T', breadcrumb: raw('<nav data-crumb=""></nav>') })).toContain(
      'data-crumb=""',
    )
    expect(render({ title: 'T', breadcrumb: 'Docs / Guides' })).toContain('Docs / Guides')
  })

  it('renders the version, updatedAt, and updatedBy meta', () => {
    const markup = render({
      title: 'T',
      version: 'v23',
      updatedAt: '2 days ago',
      updatedBy: 'Jane',
    })
    expect(markup).toContain('v23')
    expect(markup).toContain('Updated')
    expect(markup).toContain('2 days ago')
    expect(markup).toContain('Jane')
  })

  it('renders the Edit / History buttons only when their handlers are supplied', () => {
    const withActions = render({ title: 'T', onEdit: () => {}, onHistory: () => {} })
    expect(withActions).toContain('Edit')
    expect(withActions).toContain('History')
    const without = render({ title: 'T' })
    expect(without).not.toContain('Edit')
    expect(without).not.toContain('History')
  })

  it('renders the tags and extraActions slots', () => {
    const markup = render({
      title: 'T',
      tags: raw('<span data-tags=""></span>'),
      extraActions: raw('<button data-extra=""></button>'),
    })
    expect(markup).toContain('data-tags=""')
    expect(markup).toContain('data-extra=""')
  })

  it('forwards className', () => {
    const markup = render({ title: 'T', className: 'wph-cls' })
    expect(markup).toContain('wph-cls')
  })

  it('renders children and merges className without requiring legacy props', () => {
    const markup = render({
      className: 'wph-custom',
      children: raw('<span data-custom="">Custom wiki header</span>'),
    })
    expect(markup).toContain('wph-custom')
    expect(markup).toContain('data-custom=""')
    expect(markup).toContain('Custom wiki header')
    expect(markup).not.toContain('<h1')
  })

  it('renders children alongside legacy props', () => {
    const markup = render({
      title: 'Guide',
      className: 'wph-legacy',
      children: raw('<p data-extra-child="">Extra notice</p>'),
    })
    expect(markup).toContain('wph-legacy')
    expect(markup).toContain('Guide')
    expect(markup).toContain('data-extra-child=""')
    expect(markup).toContain('Extra notice')
  })

  it('renders compound sub-components with children, className, and dataMolId', () => {
    const mainHtml = renderComponent(WikiPageHeaderMain, {
      className: 'wph-main',
      dataMolId: 'wph-main-id',
      children: raw(
        `<div>${renderComponent(WikiPageHeaderTitle, {
          className: 'wph-title',
          dataMolId: 'wph-title-id',
          children: 'API Reference',
        })}${renderComponent(WikiPageHeaderActions, {
          className: 'wph-actions',
          dataMolId: 'wph-actions-id',
          children: raw('<button type="button">Share</button>'),
        })}</div>`,
      ),
    })
    const metaHtml = renderComponent(WikiPageHeaderMeta, {
      className: 'wph-meta',
      dataMolId: 'wph-meta-id',
      children: raw(
        `<div><span>v4</span>${renderComponent(WikiPageHeaderTags, {
          className: 'wph-tags',
          dataMolId: 'wph-tags-id',
          children: raw('<span>docs</span>'),
        })}</div>`,
      ),
    })
    const markup = render({
      className: 'wph-composed',
      children: raw(`<div>${mainHtml}${metaHtml}</div>`),
    })
    expect(markup).toContain('wph-composed')
    expect(markup).toContain('data-mol-id="wph-main-id"')
    expect(markup).toContain('wph-main')
    expect(markup).toContain('data-mol-id="wph-title-id"')
    expect(markup).toContain('API Reference')
    expect(markup).toContain('data-mol-id="wph-actions-id"')
    expect(markup).toContain('Share')
    expect(markup).toContain('data-mol-id="wph-meta-id"')
    expect(markup).toContain('v4')
    expect(markup).toContain('data-mol-id="wph-tags-id"')
    expect(markup).toContain('docs')
  })
})
