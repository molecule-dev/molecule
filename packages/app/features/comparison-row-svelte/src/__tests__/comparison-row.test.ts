// @vitest-environment jsdom
/**
 * Unit tests for the Svelte `ComparisonRow` — a port of
 * `@molecule/app-comparison-row-react/src/__tests__/comparison-row.test.tsx`:
 * the same behavioral assertions, rendered with a real mount (jsdom) and the
 * bonded ClassMap. The delta's tone is a ClassMap call, so the assertions
 * check which tone the row picked by what `classMap.textTone` gives for it.
 */
import '@molecule/app-framework-conformance/ui/setup'
import { createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
import { afterEach, describe, expect, it } from 'vitest'

import { getClassMap } from '@molecule/app-ui'

import ComparisonRow from '../ComparisonRow.svelte'
import ComparisonRowDelta from '../ComparisonRowDelta.svelte'
import ComparisonRowHeader from '../ComparisonRowHeader.svelte'
import ComparisonRowLabel from '../ComparisonRowLabel.svelte'
import ComparisonRowPeriod from '../ComparisonRowPeriod.svelte'
import ComparisonRowPrevious from '../ComparisonRowPrevious.svelte'
import ComparisonRowValue from '../ComparisonRowValue.svelte'
import ComparisonRowValues from '../ComparisonRowValues.svelte'
import type { ComparisonRowProps } from '../types.js'

/** The bonded ClassMap: what it gives for a tone is what the delta must carry. */
const classMap = getClassMap()

/** A snippet rendering the given markup, the way a caller fills a slot. */
const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

/**
 * Mounts `ComparisonRow` with the given props and returns the host markup.
 *
 * @param props - The row props.
 * @param propsMap - Node-valued props passed as snippets.
 * @returns The markup of the mounted row.
 */
function render(
  props: ComparisonRowProps,
  propsMap: {
    labelSnippet?: string
    currentSnippet?: string
    previousSnippet?: string
    periodLabelSnippet?: string
  } = {},
): string {
  const targetProps: ComparisonRowProps = { ...props }
  if (propsMap.labelSnippet !== undefined) targetProps.label = raw(propsMap.labelSnippet)
  if (propsMap.currentSnippet !== undefined) targetProps.current = raw(propsMap.currentSnippet)
  if (propsMap.previousSnippet !== undefined) targetProps.previous = raw(propsMap.previousSnippet)
  if (propsMap.periodLabelSnippet !== undefined)
    targetProps.periodLabel = raw(propsMap.periodLabelSnippet)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const instance = mount(ComparisonRow, { target: host, props: targetProps })
  flushSync()
  const markup = host.innerHTML
  unmount(instance)
  host.remove()
  return markup
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('ComparisonRow', () => {
  it('renders the label and current value', () => {
    const markup = render({ label: 'Revenue', current: '$12,345' })
    expect(markup).toContain('Revenue')
    expect(markup).toContain('$12,345')
  })

  it('renders the previous value (struck through) when present and omits it otherwise', () => {
    const withPrev = render({ label: 'R', current: '$100', previous: '$80' })
    expect(withPrev).toContain('$80')
    // The strikethrough is an inline style, so the assertion reads the style text.
    expect(withPrev).toContain('text-decoration: line-through')
    const without = render({ label: 'R', current: '$100' })
    expect(without).not.toContain('text-decoration: line-through')
  })

  it('renders an up arrow + percentage for a positive delta', () => {
    const markup = render({ label: 'R', current: '$1', deltaPct: 12.5 })
    expect(markup).toContain('▲')
    expect(markup).toContain('12.5%')
    expect(markup).toContain(classMap.textTone('success'))
  })

  it('renders a down arrow for a negative delta', () => {
    const markup = render({ label: 'R', current: '$1', deltaPct: -8 })
    expect(markup).toContain('▼')
    expect(markup).toContain('8.0%')
    expect(markup).toContain(classMap.textTone('error'))
  })

  it('renders the neutral dash for a zero delta', () => {
    const markup = render({ label: 'R', current: '$1', deltaPct: 0 })
    expect(markup).toContain('–')
    expect(markup).toContain(classMap.textTone('secondary'))
  })

  it('uses a custom formatDelta when supplied', () => {
    // The formatter is a snippet taking the delta as its parameter.
    const formatDelta = createRawSnippet((delta: () => number) => {
      const value = typeof delta === 'function' ? delta() : delta
      return { render: () => `<span data-fmt="">delta ${String(value)}</span>` }
    })
    const markup = render({ label: 'R', current: '$1', deltaPct: 5, formatDelta })
    expect(markup).toContain('data-fmt')
    expect(markup).toContain('delta 5')
  })

  it('renders the periodLabel and forwards className', () => {
    const markup = render({
      label: 'R',
      current: '$1',
      periodLabel: 'vs. last week',
      className: 'cr-cls',
    })
    expect(markup).toContain('vs. last week')
    expect(markup).toContain('cr-cls')
  })

  it('omits the delta chip when deltaPct is not finite', () => {
    const nanMarkup = render({ label: 'R', current: '$1', deltaPct: Number.NaN })
    expect(nanMarkup).not.toContain('NaN')
    expect(nanMarkup).not.toContain('%')
    const infMarkup = render({ label: 'R', current: '$1', deltaPct: Number.POSITIVE_INFINITY })
    expect(infMarkup).not.toContain('Infinity')
    expect(infMarkup).not.toContain('%')
  })

  it('composes children directly without legacy props', () => {
    const markup = render({
      className: 'custom-row',
      children: raw('<span data-custom="">Custom metric</span>'),
    })
    expect(markup).toContain('custom-row')
    expect(markup).toContain('Custom metric')
  })

  it('renders compound sub-components for header, label, period, values, value, previous, and delta', () => {
    const mountPart = (comp: never, props: Record<string, unknown>): string => {
      const host = document.createElement('div')
      document.body.appendChild(host)
      const instance = mount(comp, { target: host, props })
      flushSync()
      const out = host.innerHTML
      unmount(instance)
      host.remove()
      return out
    }
    expect(
      mountPart(ComparisonRowHeader as never, {
        className: 'hdr-cls',
        dataMolId: 'hdr-id',
        children: 'Hdr',
      }),
    ).toContain('data-mol-id="hdr-id"')
    expect(
      mountPart(ComparisonRowLabel as never, {
        className: 'lbl-cls',
        dataMolId: 'lbl-id',
        children: 'MRR',
      }),
    ).toContain('MRR')
    expect(
      mountPart(ComparisonRowPeriod as never, {
        className: 'per-cls',
        dataMolId: 'per-id',
        children: 'vs. last month',
      }),
    ).toContain('vs. last month')
    expect(
      mountPart(ComparisonRowValues as never, {
        className: 'vals-cls',
        dataMolId: 'vals-id',
        children: 'Vals',
      }),
    ).toContain('vals-cls')
    expect(
      mountPart(ComparisonRowValue as never, {
        className: 'val-cls',
        dataMolId: 'val-id',
        children: '$24,800',
      }),
    ).toContain('$24,800')
    expect(
      mountPart(ComparisonRowPrevious as never, {
        className: 'prev-cls',
        dataMolId: 'prev-id',
        children: '$21,300',
      }),
    ).toContain('$21,300')
    const deltaOut = mountPart(ComparisonRowDelta as never, {
      tone: 'success',
      className: 'del-cls',
      dataMolId: 'del-id',
      children: '+16.4%',
    })
    expect(deltaOut).toContain('del-cls')
    expect(deltaOut).toContain(classMap.textTone('success'))
    expect(deltaOut).toContain('+16.4%')
  })
})
