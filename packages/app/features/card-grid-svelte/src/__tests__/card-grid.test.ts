// @vitest-environment jsdom
/**
 * Unit tests for the Svelte `CardGrid` and `BentoGrid` — a port of
 * `@molecule/app-card-grid-react/src/__tests__/card-grid.test.tsx`: the same
 * behavioral assertions, rendered with Svelte in jsdom and asserted on the
 * markup the components produce.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import { createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
import { afterEach, describe, expect, it } from 'vitest'

import { inlineStyleMismatch } from '@molecule/app-framework-conformance/ui'

import BentoGrid from '../BentoGrid.svelte'
import CardGrid from '../CardGrid.svelte'
import type { BentoGridProps, CardGridProps } from '../types.js'

/** A snippet rendering the given markup, the way a caller fills a node value. */
const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

/**
 * Flushes the render, reads the document markup, then unmounts.
 *
 * @param instance - The mounted component instance.
 * @returns The markup the component produced.
 */
async function takeMarkup(instance: ReturnType<typeof mount>): Promise<string> {
  flushSync()
  const markup = document.body.innerHTML
  await unmount(instance)
  document.body.innerHTML = ''
  return markup
}

/**
 * Mounts a CardGrid and returns the markup it produced.
 *
 * @param props - The card-grid props.
 * @returns The markup the component produced.
 */
const renderCardGrid = (props: CardGridProps): Promise<string> =>
  takeMarkup(mount(CardGrid, { target: document.body, props }))

/**
 * Mounts a BentoGrid and returns the markup it produced.
 *
 * @param props - The bento-grid props.
 * @returns The markup the component produced.
 */
const renderBentoGrid = (props: BentoGridProps): Promise<string> =>
  takeMarkup(mount(BentoGrid, { target: document.body, props }))

afterEach(() => {
  document.body.innerHTML = ''
})

describe('CardGrid', () => {
  it('renders its children', async () => {
    const markup = await renderCardGrid({ children: raw('<div data-card></div>') })
    expect(markup).toContain('data-card=""')
  })

  it('forwards className', async () => {
    const markup = await renderCardGrid({ children: raw('x'), className: 'grid-cls' })
    expect(markup).toContain('grid-cls')
  })
})

describe('BentoGrid', () => {
  const items = [
    { id: 'a', content: raw('<div data-a></div>') },
    { id: 'b', content: raw('<div data-b></div>') },
  ]

  it('renders each item content', async () => {
    const markup = await renderBentoGrid({ items })
    expect(markup).toContain('data-a=""')
    expect(markup).toContain('data-b=""')
  })

  it('uses column-span styles in the default (non-areas) mode', async () => {
    const markup = await renderBentoGrid({
      items: [{ id: 'a', content: 'x', colSpan: 6, rowSpan: 2 }],
    })
    expect(inlineStyleMismatch(markup, { gridColumn: 'span 6', gridRow: 'span 2' })).toBeNull()
  })

  it('defaults col-span to 4 and row-span to 1 when unspecified', async () => {
    const markup = await renderBentoGrid({ items: [{ id: 'a', content: 'x' }] })
    expect(inlineStyleMismatch(markup, { gridColumn: 'span 4', gridRow: 'span 1' })).toBeNull()
  })

  it('uses grid-template-areas + per-item grid-area in areas mode', async () => {
    const markup = await renderBentoGrid({
      areas: "'a a b'",
      items: [{ id: 'a', content: 'x', area: 'a' }],
    })
    expect(markup).toContain('grid-template-areas')
    expect(inlineStyleMismatch(markup, { gridArea: 'a' })).toBeNull()
    expect(inlineStyleMismatch(markup, { gridColumn: 'span 4' })).not.toBeNull()
  })

  it('forwards className', async () => {
    const markup = await renderBentoGrid({ items, className: 'bento-cls' })
    expect(markup).toContain('bento-cls')
  })

  it('renders custom children and merges className', async () => {
    const markup = await renderBentoGrid({
      items,
      className: 'custom-bento',
      children: raw('<div data-child="extra">Extra cell</div>'),
    })
    expect(markup).toContain('data-child="extra"')
    expect(markup).toContain('Extra cell')
    expect(markup).toContain('custom-bento')
  })
})
